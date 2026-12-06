import { describe, expect, it } from "vitest";
import { BaseError } from "viem";
import { answerTo } from "@/components/voice";
import { resolution } from "@/lib/covers/settlement";
import { analyze, random, type Day } from "@/lib/discover/analyze";
import { typeset } from "@/lib/format";
import { toMarket, type Market } from "@/lib/gemini/market";
import type { RawEvent } from "@/lib/gemini/schema";
import type { Coverage } from "@/lib/hedge/legs";
import { easternDate, findMarket, marketDay } from "@/lib/hedge/match";
import { quoteCover } from "@/lib/hedge/quote";
import { knownStation } from "@/lib/weather/stations";
import { CHAIN_QUIET, plain } from "@/lib/words";
import type { Order } from "@/lib/db/schema";

const pick = <T,>(next: () => number, items: readonly T[]): T => items[Math.floor(next() * items.length)];
const int = (next: () => number, lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));

describe("bug-history property tests", () => {
  // Commit e850cee: voided/cancelled/unknown resolutionSide is never read as No / "missed"
  it("e850cee: non-yes/no resolutionSide always stays unresolved (null) across 200 random values", () => {
    const next = random(101);
    const badSides = ["void", "cancelled", "canceled", "pending", "open", "YES", "NO", "", "refunded", "unknown", "draw", "push"];
    for (let i = 0; i < 200; i++) {
      const side = i < badSides.length ? badSides[i] : i % 3 === 0 ? null : i % 3 === 1 ? undefined : `status_${int(next, 0, 9999)}`;
      const raw: RawEvent = {
        id: `ev-${i}`,
        type: "binary",
        ticker: "WXHIGH-AUS-26NOV14",
        title: "Highest temperature in Austin on November 14, 2026?",
        category: "Weather",
        status: "resolved",
        series: "WXHIGH",
        expiryDate: "2026-11-15T06:00:00Z",
        contracts: [
          {
            id: `c-${i}`,
            ticker: "AUS-60",
            status: "resolved",
            expiryDate: "2026-11-15T06:00:00Z",
            instrumentSymbol: "GEMI-WXHIGH-AUS-60",
            label: "60°F or below",
            strike: { type: "below", value: "60" },
            resolutionSide: side as string | null | undefined,
          },
        ],
      };
      const market = toMarket(raw);
      expect(market.contracts[0].resolvedYes).toBeNull();

      const order = { symbol: "GEMI-WXHIGH-AUS-60", side: next() < 0.5 ? "yes" : "no" } as Order;
      expect(resolution([order], market)).toBeNull();
    }
  });

  // Commit e850cee: games match Eastern calendar day, not the next UTC day
  it("e850cee: evening Eastern kickoffs always map to their Eastern date across 200 random timestamps", () => {
    const next = random(102);
    for (let i = 0; i < 200; i++) {
      const year = 2026;
      const month = int(next, 1, 12);
      const day = int(next, 1, 28);
      // 00:00–03:59 UTC is always 19:00–23:59 Eastern the PREVIOUS calendar day (EST=-5, EDT=-4)
      const utcHour = int(next, 0, 3);
      const utcMin = int(next, 0, 59);
      const iso = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T${String(utcHour).padStart(2, "0")}:${String(utcMin).padStart(2, "0")}:00Z`;
      const utcDate = iso.slice(0, 10);
      const market = {
        subject: { family: "game" as const, league: "NBA", teams: [] },
        startsAt: iso,
        expiresAt: iso,
      };
      const mDay = marketDay(market);
      expect(mDay).toBe(easternDate(new Date(iso)));
      expect(mDay).not.toBe(utcDate);
    }
  });

  // Commit 5067caf: exact team prefix matches outrank non-prefix substring matches
  it("5067caf: exact team name or prefix always outranks substring matches across 100 trials", async () => {
    const next = random(103);
    const pairs = [
      ["Miami", "North Miami"],
      ["Texas", "North Texas"],
      ["Utah", "Southern Utah"],
      ["Carolina", "North Carolina"],
      ["Virginia", "West Virginia"],
    ];
    for (let i = 0; i < 100; i++) {
      const [wanted, superTeam] = pick(next, pairs);
      const exactTeam = `${wanted} Heat`;
      const mSub: Market = {
        ticker: `NBA-SUB-${i}`,
        title: `${superTeam} vs Rival`,
        category: "Sports",
        status: "active",
        subject: { family: "game", league: "NBA", teams: [{ name: superTeam, abbreviation: "SUB" }, { name: "Rival", abbreviation: "RIV" }] },
        structure: "moneyline",
        unit: null,
        expiresAt: "2026-11-20T02:00:00Z",
        startsAt: "2026-11-20T00:00:00Z",
        volume24h: 1000,
        contracts: [{ symbol: "SUB", label: superTeam, outcome: { kind: "team", team: superTeam, abbreviation: "SUB" }, yesBid: 0.4, yesAsk: 0.5, last: 0.45, postOnly: false, tick: 0.01, minQuantity: 1, rules: "", resolvedYes: null }],
      };
      const mPrefix: Market = {
        ticker: `NBA-PFX-${i}`,
        title: `${exactTeam} vs Rival`,
        category: "Sports",
        status: "active",
        subject: { family: "game", league: "NBA", teams: [{ name: exactTeam, abbreviation: "PFX" }, { name: "Rival", abbreviation: "RIV" }] },
        structure: "moneyline",
        unit: null,
        // Later start time than mSub so rank MUST decide, not startsAt
        expiresAt: "2026-11-21T02:00:00Z",
        startsAt: "2026-11-21T00:00:00Z",
        volume24h: 1000,
        contracts: [{ symbol: "PFX", label: exactTeam, outcome: { kind: "team", team: exactTeam, abbreviation: "PFX" }, yesBid: 0.4, yesAsk: 0.5, last: 0.45, postOnly: false, tick: 0.01, minQuantity: 1, rules: "", resolvedYes: null }],
      };
      const list = next() < 0.5 ? [mSub, mPrefix] : [mPrefix, mSub];
      const found = await findMarket(
        { summary: `${wanted} loses`, lossUsd: 200, on: null, recurring: false, proxyNote: null, trigger: { family: "game", team: wanted, outcome: "loses" } },
        async () => list,
      );
      expect(found?.ticker).toBe(mPrefix.ticker);
    }
  });

  // Commit 5289600: after midnight Eastern before tomorrow's markets are listed, still falls back to today
  it("5289600: temperature market lookup after midnight Eastern falls back to today if tomorrow not yet listed", async () => {
    const next = random(104);
    for (let i = 0; i < 100; i++) {
      const hourUtc = int(next, 5, 9); // 00:00–04:59 EST
      const now = new Date(`2026-11-20T0${hourUtc}:${String(int(next, 0, 59)).padStart(2, "0")}:00Z`);
      const today = easternDate(now);
      const mk = (day: string): Market => ({
        ticker: `WXHIGH-AUS-${day}`,
        title: `Highest temperature in Austin on ${day}`,
        category: "Weather",
        status: "active",
        subject: { family: "temperature", city: "Austin", cityCode: "AUS", station: "KAUS", day },
        structure: "partition",
        unit: "°F",
        expiresAt: `${day}T23:59:00Z`,
        startsAt: null,
        volume24h: 100,
        contracts: [],
      });

      const onlyToday = await findMarket(
        { summary: "cold", lossUsd: 300, on: null, recurring: false, proxyNote: null, trigger: { family: "temperature", city: "Austin", direction: "below", threshold: 60 } },
        async () => [mk(today)],
        now,
      );
      expect(onlyToday?.ticker).toBe(`WXHIGH-AUS-${today}`);

      const withTomorrow = await findMarket(
        { summary: "cold", lossUsd: 300, on: null, recurring: false, proxyNote: null, trigger: { family: "temperature", city: "Austin", direction: "below", threshold: 60 } },
        async () => [mk(today), mk("2026-11-21")],
        now,
      );
      expect(withTomorrow?.ticker).toBe("WXHIGH-AUS-2026-11-21");
    }
  });

  // Commit 8728fd5: typeset repairs corrupted degree symbols and strips all control/replacement chars
  it("8728fd5: typeset always restores ° before F/C and strips control/replacement chars across 200 random strings", () => {
    const next = random(105);
    const badChars = ["\u0000", "\u0001", "\u0007", "\u001f", "\ufffd"];
    for (let i = 0; i < 200; i++) {
      const temp = int(next, -20, 120);
      const unit = next() < 0.5 ? "F" : "C";
      const junk = pick(next, badChars) + (next() < 0.5 ? pick(next, badChars) : "");
      const extraJunk = pick(next, badChars);
      const input = `Patio${extraJunk} closes below ${temp}${junk}${unit} on Joe's deck`;
      const out = typeset(input);
      expect(out).toContain(`${temp}°${unit}`);
      expect(out).not.toMatch(/[\u0000-\u0008\u000b-\u001f\ufffd]/);
      expect(out).toContain("Joe’s");
    }
  });

  // Commit 8728fd5: plain() never exposes viem BaseError internals
  it("8728fd5: plain() always maps viem BaseError to CHAIN_QUIET without leaking addresses", () => {
    const next = random(106);
    for (let i = 0; i < 100; i++) {
      const addr = `0x${Array.from({ length: 40 }, () => int(next, 0, 15).toString(16)).join("")}`;
      const err = new BaseError(`RPC internal error calling ${addr} with data 0xdeadbeef`);
      const msg = plain(err);
      expect(msg).toBe(CHAIN_QUIET);
      expect(msg).not.toContain("0x");
    }
  });

  // Commit 7e8f2a6: voice confirmation safety — refusal always wins, risk descriptions never confirm
  it("7e8f2a6: answerTo never returns 'yes' when a refusal, digit, 'if', 'my', or >8 words is present", () => {
    const next = random(107);
    const goWords = ["yes", "yeah", "go ahead", "sure", "confirm", "cover", "buy"];
    const stopWords = ["no", "nope", "cancel", "stop", "wait", "dont", "do not", "not now"];
    for (let i = 0; i < 200; i++) {
      const g = pick(next, goWords);
      const s = pick(next, stopWords);
      // Refusal + confirmation in either order must never buy
      expect(answerTo(`${g} ${s}`)).toBe("no");
      expect(answerTo(`${s} ${g}`)).toBe("no");
      // Anything with a number, "if", "my", or >8 words must be treated as a new bad day (null)
      expect(answerTo(`${g} $${int(next, 10, 999)}`)).toBeNull();
      expect(answerTo(`if it rains ${g}`)).toBeNull();
      expect(answerTo(`${g} my patio`)).toBeNull();
      // "cover" / "buy" in a 5-8 word sentence must never trigger buy
      expect(answerTo(`cover the patio tomorrow afternoon please`)).toBeNull();
      expect(answerTo(`buy some protection for rain soon`)).toBeNull();
    }
  });

  // Commit a69c5c6: every known weather station has US coordinates
  it("a69c5c6: every known settlement station has US coordinates and valid IANA America/Pacific timezone", () => {
    const codes = [
      "ABQ", "ANC", "ATL", "AUS", "BHM", "BNA", "BOS", "BUF", "BWI", "CHI", "CLE", "CMH", "CVG",
      "DCA", "DEN", "DFW", "DTW", "HOU", "IND", "JAX", "LA", "LAS", "LAX", "MCI", "MCO", "MDW",
      "MEM", "MIA", "MKE", "MSP", "MSY", "NYC", "OKC", "OMA", "ORD", "PDX", "PHL", "PHX", "PIT",
      "RDU", "SAN", "SAT", "SEA", "SFO", "SLC", "STL", "TPA", "TUS",
    ];
    for (const code of codes) {
      const st = knownStation(code);
      if (!st) continue;
      expect(st.latitude).toBeGreaterThanOrEqual(18);
      expect(st.latitude).toBeLessThanOrEqual(72);
      expect(st.longitude).toBeGreaterThanOrEqual(-180);
      expect(st.longitude).toBeLessThanOrEqual(-65);
      expect(st.timezone).toMatch(/^(America|Pacific)\//);
    }
  });

  // Commits e850cee & 05816c8: coverage quote & resting price invariants
  it("e850cee/05816c8: quoteCover respects resting ceiling, forecast cap, fee non-negativity, and postOnly", () => {
    const next = random(108);
    for (let i = 0; i < 200; i++) {
      const legCount = int(next, 1, 4);
      const tick = 0.01;
      const legs = Array.from({ length: legCount }, (_, idx) => {
        const bid = Math.round((0.02 + next() * 0.45) * 100) / 100;
        const ask = Math.min(0.99, Math.round((bid + 0.01 + next() * 0.4) * 100) / 100);
        return {
          symbol: `LEG-${idx}`,
          label: `Leg ${idx}`,
          side: "yes" as const,
          bid,
          ask,
          postOnly: i % 5 === 0 && idx === 0,
          tick,
        };
      });
      const coverage: Coverage = { legs, pays: "test", snappedTo: null };
      const lossUsd = int(next, 10, 5000);
      const ratio = Math.round((0.1 + next() * 0.9) * 100) / 100;
      const fair = legs.map(() => (next() < 0.5 ? null : Math.round((0.01 + next() * 0.98) * 100) / 100));

      const q = quoteCover(coverage, lossUsd, ratio, fair);
      expect(q.contracts).toBe(q.payout);
      if (legs.some((l) => l.postOnly)) {
        expect(q.now).toBeNull();
      } else {
        expect(q.now).not.toBeNull();
        expect(q.now!.fees).toBeGreaterThanOrEqual(0);
        expect(q.now!.total).toBe(Math.round((q.now!.premium + q.now!.fees) * 100) / 100);
      }
      if (q.resting) {
        expect(q.resting.fees).toBeGreaterThanOrEqual(0);
        expect(q.resting.total).toBe(Math.round((q.resting.premium + q.resting.fees) * 100) / 100);
        q.resting.prices.forEach((p, idx) => {
          const l = legs[idx];
          const mid = (l.bid! + l.ask!) / 2;
          // Forecast can talk the bid down, never above mid (unless bid > mid which can't happen here)
          expect(p).toBeLessThanOrEqual(Math.max(l.tick, l.ask! - l.tick) + 1e-9);
          expect(p).toBeGreaterThanOrEqual(l.tick - 1e-9);
          if (fair[idx] !== null && fair[idx]! > mid) {
            expect(p).toBeLessThanOrEqual(mid + 1e-9);
          }
        });
      }
      if (q.marketOdds !== null) {
        expect(q.marketOdds).toBeGreaterThanOrEqual(0);
        expect(q.marketOdds).toBeLessThanOrEqual(1);
      }
    }
  });

  // Commit df8d4ee + performance overhaul verification: optimized analyze() matches naive O(R*N) reference
  it("df8d4ee: optimized analyze() produces exact same results as naive alternating-projection reference", () => {
    function naiveWithin(values: number[], wOf: number[], wCount: number, mOf: number[], mCount: number): number[] {
      const out = values.slice();
      for (let r = 0; r < 12; r++) {
        for (const [of, count] of [[wOf, wCount], [mOf, mCount]] as const) {
          const sum = new Float64Array(count);
          const n = new Float64Array(count);
          for (let i = 0; i < out.length; i++) { sum[of[i]] += out[i]; n[of[i]]++; }
          for (let i = 0; i < out.length; i++) out[i] -= sum[of[i]] / n[of[i]];
        }
      }
      return out;
    }

    const weekday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();
    const month = (day: string) => day.slice(0, 7);
    const idx = (keys: (string | number)[]) => {
      const seen = new Map<string | number, number>();
      const of = keys.map((k) => seen.get(k) ?? (seen.set(k, seen.size), seen.size - 1));
      return { of, count: seen.size };
    };

    const next = random(109);
    const WEEKDAY = [1500, 950, 900, 980, 1050, 1400, 1750];
    for (let trial = 0; trial < 8; trial++) {
      const nDays = int(next, 90, 220);
      const isCold = trial % 2 === 0;
      const days: Day[] = Array.from({ length: nDays }, (_, i) => {
        const date = new Date(Date.UTC(2026, 0, 1 + i));
        const season = Math.sin(((date.getUTCMonth() - 3) / 12) * 2 * Math.PI);
        const high = Math.round(70 + 18 * season + (next() + next() - 1) * 14);
        const drop = isCold ? (high <= 60 ? -320 : 0) : high >= 84 ? -310 : 0;
        const amount = WEEKDAY[date.getUTCDay()] + (next() - 0.5) * 120 + drop;
        return { day: date.toISOString().slice(0, 10), amount, high };
      });

      const fast = analyze(days, 7);
      // Compare best threshold & loss against naive scan on the unshuffled series
      const w = idx(days.map((d) => weekday(d.day)));
      const m = idx(days.map((d) => month(d.day)));
      const highs = days.map((d) => d.high);
      const sales = naiveWithin(days.map((d) => d.amount), w.of, w.count, m.of, m.count);
      const sorted = [...highs].sort((a, b) => a - b);
      const lowest = sorted[Math.floor(sorted.length * 0.05)];
      const highest = sorted[Math.ceil(sorted.length * 0.95) - 1];
      const minSide = Math.max(8, Math.ceil(days.length * 0.04));
      const freedom = days.length - w.count - m.count;

      let best: { threshold: number; effect: number; t: number } | null = null;
      for (let tVal = lowest; tVal < highest; tVal++) {
        const cold = highs.map((h) => (h <= tVal ? 1 : 0));
        const cnt = cold.reduce<number>((a, b) => a + b, 0);
        if (cnt < minSide || highs.length - cnt < minSide) continue;
        const x = naiveWithin(cold, w.of, w.count, m.of, m.count);
        let xx = 0, xy = 0;
        for (let i = 0; i < x.length; i++) { xx += x[i] * x[i]; xy += x[i] * sales[i]; }
        if (xx < minSide / 4) continue;
        const effect = xy / xx;
        let left = 0;
        for (let i = 0; i < x.length; i++) left += (sales[i] - effect * x[i]) ** 2;
        const t = effect / Math.sqrt(left / freedom / xx);
        if (!best || Math.abs(t) > Math.abs(best.t)) best = { threshold: tVal, effect, t };
      }

      if (fast.finding && best) {
        const dir = best.effect < 0 ? "below" : "above";
        const expectedThreshold = dir === "below" ? best.threshold : best.threshold + 1;
        expect(fast.finding.direction).toBe(dir);
        expect(fast.finding.threshold).toBe(expectedThreshold);
        expect(fast.finding.lossUsd).toBe(Math.round(Math.abs(best.effect)));
      }
    }
  });
});
