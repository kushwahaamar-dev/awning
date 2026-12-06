import { performance } from "node:perf_hooks";
import { analyze } from "../src/lib/discover/analyze.ts";

function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WEEKDAY = [1500, 950, 900, 980, 1050, 1400, 1750];

function makeDays(length, seed, effect = () => 0) {
  const next = random(seed);
  const bell = () => (next() + next() + next() + next() - 2) * 0.87;
  return Array.from({ length }, (_, i) => {
    const date = new Date(Date.UTC(2025, 10, 14 + i));
    const season = Math.sin(((date.getUTCMonth() - 3) / 12) * 2 * Math.PI);
    const high = Math.round(72 + 20 * season + 8 * bell());
    const amount = WEEKDAY[date.getUTCDay()] + 90 * bell() + effect(high);
    return { day: date.toISOString().slice(0, 10), amount, high };
  });
}

function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const median = s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  return { median, min: s[0], max: s[s.length - 1] };
}

const cases = [
  { name: "365d_cold", days: makeDays(365, 1, (h) => (h <= 62 ? -300 : 0)) },
  { name: "365d_null", days: makeDays(365, 3) },
  { name: "730d_hot", days: makeDays(730, 2, (h) => (h >= 88 ? -260 : 0)) },
];

const RUNS = Number(process.env.BENCH_RUNS ?? 25);

for (const c of cases) {
  const first = analyze(c.days);
  const times = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    analyze(c.days);
    times.push(performance.now() - t0);
  }
  const { median, min, max } = stats(times);
  console.log(
    JSON.stringify({
      case: c.name,
      runs: RUNS,
      medianMs: Number(median.toFixed(3)),
      minMs: Number(min.toFixed(3)),
      maxMs: Number(max.toFixed(3)),
      finding: first.finding,
    }),
  );
}
