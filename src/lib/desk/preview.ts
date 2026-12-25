import type { Market } from "../gemini/market";
import { forecastBuckets, type BucketForecast } from "./forecast";

const REUSE_MS = 5 * 60_000;
const MAX_ENTRIES = 50;

type Entry = { at: number; read: Promise<BucketForecast> };
const recent = new Map<string, Entry>();

/**
 * The forecast behind the free quote. Moving the cover slider asks again for the same market, so one read is
 * reused for a few minutes and visitors asking together share it. The paid forecast (/api/desk/forecast) does not
 * come through here: what is sold is always read fresh. The result is frozen because every caller shares it.
 */
export function previewForecast(market: Market): Promise<BucketForecast> {
  const { subject } = market;
  // Anything that is not a temperature market is refused by forecastBuckets, and refusals are not kept.
  if (subject.family !== "temperature") return forecastBuckets(market);
  const key = `${subject.cityCode}|${subject.day}|${market.ticker}`;
  const now = Date.now();

  const held = recent.get(key);
  if (held && now - held.at < REUSE_MS) return held.read;

  for (const [oldKey, entry] of recent) if (now - entry.at >= REUSE_MS) recent.delete(oldKey);
  while (recent.size >= MAX_ENTRIES) recent.delete(recent.keys().next().value!);

  const read = forecastBuckets(market).then((forecast) => Object.freeze({ ...forecast, probability: Object.freeze(forecast.probability) }));
  const entry = { at: now, read };
  recent.set(key, entry);
  // A failed read is not worth keeping: the next quote tries again.
  read.catch(() => {
    if (recent.get(key) === entry) recent.delete(key);
  });
  return read;
}
