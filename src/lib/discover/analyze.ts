/** One day of takings, with the high recorded that day. */
export type Day = { day: string; amount: number; high: number };

export type Finding = {
  /** Whether the loss comes on days at or below the threshold, or at or above it. */
  direction: "below" | "above";
  /** Daily high in whole °F at which the loss starts. */
  threshold: number;
  /** What such a day costs, against other days in the same month and on the same weekday. */
  lossUsd: number;
  /** The range the loss plausibly lies in: two standard errors either side. */
  range: [number, number];
  /** How many of the days in the data were like that. */
  badDays: number;
  days: number;
  /** Chance of an effect this strong turning up in sales that don't depend on the weather at all. */
  chance: number;
};

/** Each day's takings against what that weekday in that month normally brings in. */
export type Deviation = Day & { deviation: number; bad: boolean };

export type Analysis = { finding: Finding; days: Deviation[] } | { finding: null; reason: string };

const MIN_DAYS = 60;
const SHUFFLES = 800;
const ROUNDS = 12;

const weekday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();
const month = (day: string) => day.slice(0, 7);

type Index = { of: Int32Array; count: number };

/** Numbers each distinct key 0, 1, 2… so groups can be indexed by array. */
function index(keys: (string | number)[]): Index {
  const seen = new Map<string | number, number>();
  const of = new Int32Array(keys.length);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    let id = seen.get(key);
    if (id === undefined) {
      id = seen.size;
      seen.set(key, id);
    }
    of[i] = id;
  }
  return { of, count: seen.size };
}

/**
 * Takes the weekday pattern and the month-to-month level out of a series, leaving what is particular
 * to each day. With two groupings there is no closed form, so it removes each group's mean in turn
 * until nothing is left to remove (alternating projections).
 */
function within(values: number[], groups: Index[]): Float64Array {
  const out = Float64Array.from(values);
  const maxCount = Math.max(...groups.map((g) => g.count));
  const sum = new Float64Array(maxCount);
  const n = new Float64Array(maxCount);
  for (let round = 0; round < ROUNDS; round++) {
    for (const { of, count } of groups) {
      sum.fill(0, 0, count);
      n.fill(0, 0, count);
      for (let i = 0; i < out.length; i++) {
        const g = of[i];
        sum[g] += out[i];
        n[g]++;
      }
      for (let g = 0; g < count; g++) sum[g] /= n[g];
      for (let i = 0; i < out.length; i++) out[i] -= sum[of[i]];
    }
  }
  return out;
}

type ScanResult = { threshold: number; effect: number; error: number; t: number };

/**
 * Precomputed operator for 12-round alternating projection on [weekdays, months] and
 * month-invariant threshold terms. Because shuffling temperatures within each month preserves
 * per-month counts at every threshold, each shuffle only needs one O(N) histogram pass over
 * weekday counts and sales, followed by O(W^2) (W <= 7) algebra per valid threshold.
 */
class ThresholdScanner {
  private readonly n: number;
  private readonly W: number;
  private readonly K: number;
  private readonly lowest: number;
  private readonly freedom: number;
  private readonly minXX: number;
  private readonly wOf: Int32Array;
  private readonly sales: Float64Array;
  private readonly yy: number;
  // W x W matrices: A_dw = (sum_{k=0}^{R-1} Q^k) * D_W^{-1}, S = D_W - C D_M^{-1} C^T
  private readonly A_dw: Float64Array;
  private readonly S: Float64Array;
  private readonly yEff: Float64Array;
  // Per-threshold month-invariant quantities (valid[k] = 1 iff count in [minSide, N - minSide])
  private readonly valid: Uint8Array;
  private readonly xxBase: Float64Array;
  private readonly yBase: Float64Array;
  private readonly bv: Float64Array; // K * W
  private readonly cb0: Float64Array; // K * W
  // Reusable scratch buffers (zero allocations per scan)
  private readonly binSales: Float64Array;
  private readonly binW: Int32Array;
  private readonly sw: Float64Array;
  private readonly alpha: Float64Array;

  constructor(
    bins: Int32Array,
    sales: Float64Array,
    weekdays: Index,
    months: Index,
    lowest: number,
    K: number,
    minSide: number,
    freedom: number,
  ) {
    const n = bins.length;
    const W = weekdays.count;
    const M = months.count;
    this.n = n;
    this.W = W;
    this.K = K;
    this.lowest = lowest;
    this.freedom = freedom;
    this.minXX = minSide / 4;
    this.wOf = weekdays.of;
    this.sales = sales;

    const nW = new Float64Array(W);
    const nM = new Float64Array(M);
    const C = new Float64Array(W * M);
    const Yw = new Float64Array(W);
    const Ym = new Float64Array(M);
    let yy = 0;
    for (let i = 0; i < n; i++) {
      const w = weekdays.of[i];
      const m = months.of[i];
      const y = sales[i];
      nW[w]++;
      nM[m]++;
      C[w * M + m]++;
      Yw[w] += y;
      Ym[m] += y;
      yy += y * y;
    }
    this.yy = yy;

    // Q[w, w'] = (1 / nW[w]) * sum_m C[w,m] * C[w',m] / nM[m]
    // S[w, w'] = (w == w' ? nW[w] : 0) - sum_m C[w,m] * C[w',m] / nM[m]
    const Q = new Float64Array(W * W);
    const S = new Float64Array(W * W);
    for (let w = 0; w < W; w++) {
      S[w * W + w] = nW[w];
      for (let wp = 0; wp < W; wp++) {
        let dot = 0;
        for (let m = 0; m < M; m++) dot += (C[w * M + m] * C[wp * M + m]) / nM[m];
        Q[w * W + wp] = dot / nW[w];
        S[w * W + wp] -= dot;
      }
    }
    this.S = S;

    // Accumulate A = sum_{k=0}^{ROUNDS-1} Q^k and B = sum_{k=0}^{ROUNDS-2} Q^k
    const A = new Float64Array(W * W);
    const B = new Float64Array(W * W);
    let pow = new Float64Array(W * W);
    for (let w = 0; w < W; w++) pow[w * W + w] = 1;
    for (let r = 0; r < ROUNDS; r++) {
      for (let i = 0; i < W * W; i++) {
        A[i] += pow[i];
        if (r < ROUNDS - 1) B[i] += pow[i];
      }
      if (r < ROUNDS - 1) {
        const nextPow = new Float64Array(W * W);
        for (let i = 0; i < W; i++) {
          for (let j = 0; j < W; j++) {
            let s = 0;
            for (let k = 0; k < W; k++) s += pow[i * W + k] * Q[k * W + j];
            nextPow[i * W + j] = s;
          }
        }
        pow = nextPow;
      }
    }

    const A_dw = new Float64Array(W * W);
    for (let i = 0; i < W; i++) {
      for (let j = 0; j < W; j++) A_dw[i * W + j] = A[i * W + j] / nW[j];
    }
    this.A_dw = A_dw;

    // yEff = Yw - C * (Ym / nM)
    const yEff = new Float64Array(W);
    for (let w = 0; w < W; w++) {
      let s = Yw[w];
      for (let m = 0; m < M; m++) s -= (C[w * M + m] * Ym[m]) / nM[m];
      yEff[w] = s;
    }
    this.yEff = yEff;

    // Month-level histogram of bins (invariant under shuffleWithinMonths)
    const binCount = new Int32Array(K);
    const binM = new Int32Array(K * M);
    for (let i = 0; i < n; i++) {
      const b = bins[i];
      if (b < K) {
        binCount[b]++;
        binM[b * M + months.of[i]]++;
      }
    }

    this.valid = new Uint8Array(K);
    this.xxBase = new Float64Array(K);
    this.yBase = new Float64Array(K);
    this.bv = new Float64Array(K * W);
    this.cb0 = new Float64Array(K * W);

    const sm = new Float64Array(M);
    const b0 = new Float64Array(M);
    const v = new Float64Array(W);
    let count = 0;
    for (let k = 0; k < K; k++) {
      count += binCount[k];
      const baseM = k * M;
      for (let m = 0; m < M; m++) sm[m] += binM[baseM + m];
      if (count < minSide || n - count < minSide) continue;
      this.valid[k] = 1;

      let b0Sm = 0;
      let b0Ym = 0;
      for (let m = 0; m < M; m++) {
        const val = sm[m] / nM[m];
        b0[m] = val;
        b0Sm += val * sm[m];
        b0Ym += val * Ym[m];
      }
      this.xxBase[k] = count - b0Sm;
      this.yBase[k] = b0Ym;

      const baseW = k * W;
      for (let w = 0; w < W; w++) {
        let cb = 0;
        for (let m = 0; m < M; m++) cb += C[w * M + m] * b0[m];
        this.cb0[baseW + w] = cb;
        v[w] = cb / nW[w];
      }
      for (let w = 0; w < W; w++) {
        let s = 0;
        for (let wp = 0; wp < W; wp++) s += B[w * W + wp] * v[wp];
        this.bv[baseW + w] = s;
      }
    }

    this.binSales = new Float64Array(K);
    this.binW = new Int32Array(K * W);
    this.sw = new Float64Array(W);
    this.alpha = new Float64Array(W);
  }

  /**
   * For each candidate threshold, how much takings change on days at or below it, and how sure that is.
   * A day at or above T+1 is exactly a day not at or below T, so one pass covers both directions:
   * a negative effect is a loss in the cold, a positive one a loss in the heat.
   */
  scan(bins: Int32Array): ScanResult | null {
    const { n, W, K, wOf, sales, binSales, binW, valid, A_dw, S, yEff, xxBase, yBase, bv, cb0, sw, alpha, yy, freedom, minXX } = this;
    binSales.fill(0);
    binW.fill(0);
    for (let i = 0; i < n; i++) {
      const b = bins[i];
      if (b < K) {
        binSales[b] += sales[i];
        binW[b * W + wOf[i]]++;
      }
    }

    sw.fill(0);
    let cumSales = 0;
    let best: ScanResult | null = null;
    let bestAbsT = -1;

    for (let k = 0; k < K; k++) {
      cumSales += binSales[k];
      const baseW = k * W;
      for (let w = 0; w < W; w++) sw[w] += binW[baseW + w];
      if (!valid[k]) continue;

      // alpha = A_dw * sw - bv[k]
      for (let w = 0; w < W; w++) {
        let s = -bv[baseW + w];
        const row = w * W;
        for (let wp = 0; wp < W; wp++) s += A_dw[row + wp] * sw[wp];
        alpha[w] = s;
      }

      // xx = xxBase[k] - 2 * alpha . (sw - cb0[k]) + alpha^T S alpha
      // xy = cumSales - alpha . yEff - yBase[k]
      let xx = xxBase[k];
      let xy = cumSales - yBase[k];
      for (let w = 0; w < W; w++) {
        const aw = alpha[w];
        xy -= aw * yEff[w];
        let sAlpha = 0;
        const row = w * W;
        for (let wp = 0; wp < W; wp++) sAlpha += S[row + wp] * alpha[wp];
        xx += aw * (sAlpha - 2 * (sw[w] - cb0[baseW + w]));
      }

      // A threshold that only ever separates whole months says nothing once months are accounted for.
      if (xx < minXX) continue;

      const effect = xy / xx;
      const left = Math.max(0, yy - effect * xy);
      const error = Math.sqrt(left / freedom / xx);
      const t = effect / error;
      const absT = Math.abs(t);
      if (!best || absT > bestAbsT) {
        best = { threshold: this.lowest + k, effect, error, t };
        bestAbsT = absT;
      }
    }
    return best;
  }
}

/** A small seeded generator, so the same data always gives the same answer. */
export function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Precomputes day indices per month for zero-allocation in-place Fisher-Yates shuffles. */
function monthSlots(months: Index): Int32Array[] {
  const counts = new Int32Array(months.count);
  for (let i = 0; i < months.of.length; i++) counts[months.of[i]]++;
  const slots = Array.from({ length: months.count }, (_, m) => new Int32Array(counts[m]));
  counts.fill(0);
  for (let i = 0; i < months.of.length; i++) {
    const m = months.of[i];
    slots[m][counts[m]++] = i;
  }
  return slots;
}

/** Reorders binned highs among the days of each month, keeping seasons while breaking the day-to-day link with sales. */
function shuffleBinsWithinMonths(src: Int32Array, out: Int32Array, slots: Int32Array[], next: () => number) {
  out.set(src);
  for (let m = 0; m < slots.length; m++) {
    const days = slots[m];
    for (let i = days.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1));
      const di = days[i];
      const dj = days[j];
      const tmp = out[di];
      out[di] = out[dj];
      out[dj] = tmp;
    }
  }
}

/**
 * Looks for the daily high at which takings drop.
 *
 * Every day is compared with other days in the same month and on the same weekday, so a busy
 * Saturday or a slow January isn't mistaken for weather. Because many thresholds are tried, the
 * strongest one would look significant by luck alone; the chance reported is how often shuffled
 * weather produces an effect at least as strong at its own best threshold.
 */
export function analyze(input: Day[], seed = 7): Analysis {
  const days = input.filter((d) => Number.isFinite(d.amount) && Number.isFinite(d.high)).map((d) => ({ ...d, high: Math.round(d.high) }));
  if (days.length < MIN_DAYS)
    return { finding: null, reason: `This needs at least ${MIN_DAYS} days of sales with weather on record. There are ${days.length}.` };

  const weekdays = index(days.map((d) => weekday(d.day)));
  const months = index(days.map((d) => month(d.day)));
  const groups = [weekdays, months];
  const highs = days.map((d) => d.high);
  const sales = within(
    days.map((d) => d.amount),
    groups,
  );

  const sorted = [...highs].sort((a, b) => a - b);
  const lowest = sorted[Math.floor(sorted.length * 0.05)];
  const highest = sorted[Math.ceil(sorted.length * 0.95) - 1];
  const K = Math.max(0, highest - lowest);
  const minSide = Math.max(8, Math.ceil(days.length * 0.04));
  const freedom = days.length - weekdays.count - months.count;

  if (freedom <= 0 || K === 0) {
    return { finding: null, reason: "The weather didn’t vary enough within each month to compare like with like." };
  }

  const bins = new Int32Array(days.length);
  for (let i = 0; i < days.length; i++) {
    const h = highs[i];
    bins[i] = h <= lowest ? 0 : h >= highest ? K : h - lowest;
  }

  const scanner = new ThresholdScanner(bins, sales, weekdays, months, lowest, K, minSide, freedom);
  const best = scanner.scan(bins);
  if (!best) return { finding: null, reason: "The weather didn’t vary enough within each month to compare like with like." };

  const next = random(seed);
  const slots = monthSlots(months);
  const shuffled = new Int32Array(days.length);
  const bestAbsT = Math.abs(best.t);
  let asStrong = 0;
  for (let i = 0; i < SHUFFLES; i++) {
    shuffleBinsWithinMonths(bins, shuffled, slots, next);
    const res = scanner.scan(shuffled);
    if (res && Math.abs(res.t) >= bestAbsT) asStrong++;
  }
  const chance = (asStrong + 1) / (SHUFFLES + 1);

  const typical = days.reduce((sum, d) => sum + d.amount, 0) / days.length;
  const loss = Math.abs(best.effect);
  // One file in a hundred with no weather effect at all will still pass this. That is the price of
  // finding real ones, and why the page shows the chance instead of hiding it.
  if (chance > 0.01 || loss < typical * 0.03) {
    return { finding: null, reason: "There’s no clear link between the daily high and your sales in this data." };
  }

  const direction = best.effect < 0 ? "below" : "above";
  const threshold = direction === "below" ? best.threshold : best.threshold + 1;
  const isBad = (high: number) => (direction === "below" ? high <= threshold : high >= threshold);
  return {
    finding: {
      direction,
      threshold,
      lossUsd: Math.round(loss),
      range: [Math.max(0, Math.round(loss - 2 * best.error)), Math.round(loss + 2 * best.error)],
      badDays: highs.filter(isBad).length,
      days: days.length,
      chance,
    },
    days: days.map((d, i) => ({ ...d, deviation: sales[i], bad: isBad(d.high) })),
  };
}
