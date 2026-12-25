import type { Station } from "../weather/stations";

type Daily = { time: string[]; temperature_2m_max: (number | null)[] };
const TRIES = 3;
// The archive has been seen to fail on a whole year asked for at once and answer for a few months, so a span is asked for in stretches of this many days.
const STRETCH_DAYS = 120;
const DAY_MS = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** A span of days cut into stretches short enough for the archive, each as its first and last day. */
function stretches(from: string, to: string) {
  const out: [from: string, to: string][] = [];
  const end = Date.parse(to);
  for (let start = Date.parse(from); start <= end; start += STRETCH_DAYS * DAY_MS) out.push([isoDay(start), isoDay(Math.min(end, start + (STRETCH_DAYS - 1) * DAY_MS))]);
  return out;
}

/**
 * The archive is a free public service. Now and then it answers with an error, or with words where the
 * figures should be, and answers properly when asked again; so it is asked up to three times.
 */
async function ask(url: URL): Promise<Daily> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { cache: "no-store" }).catch(() => null);
    const body: { daily?: Daily } | null = res?.ok ? await res.json().catch(() => null) : null;
    if (body?.daily) return body.daily;
    if (attempt === TRIES) throw new Error("The weather archive isn’t answering right now. Try again in a minute.");
    await new Promise((resolve) => setTimeout(resolve, 700 * attempt));
  }
}

async function fetchHighs(station: Station, from: string, to: string): Promise<ReadonlyMap<string, number>> {
  const parts = await Promise.all(
    stretches(from, to).map(([start, end]) => {
      const url = new URL("https://archive-api.open-meteo.com/v1/archive");
      url.search = new URLSearchParams({
        latitude: String(station.latitude),
        longitude: String(station.longitude),
        start_date: start,
        end_date: end,
        daily: "temperature_2m_max",
        temperature_unit: "fahrenheit",
        timezone: station.timezone,
      }).toString();
      return ask(url);
    }),
  );

  const highs = new Map<string, number>();
  for (const daily of parts) {
    daily.time.forEach((day, i) => {
      const high = daily.temperature_2m_max[i];
      if (high !== null) highs.set(day, high);
    });
  }
  return highs;
}

// Spans already asked for, kept so that one sample click after another does not ask the archive for the same year again.
// The archive trails the present by a few days and the newest days can be revised once better data lands, so a span that
// reaches up to the present is kept briefly and an older one for the day. Uploaded sales choose their own spans, hence the cap.
const MAX_SPANS = 24;
const RECENT_DAYS = 14;
const RECENT_KEPT_MS = 3 * 3_600_000;
const OLD_KEPT_MS = 24 * 3_600_000;
const spans = new Map<string, { highs: Promise<ReadonlyMap<string, number>>; until: number }>();

/**
 * The daily high at a station for each day in a span, in °F, from Open-Meteo's archive. This is a
 * reanalysis for the station's location, not the station's own log, so a day can differ from the
 * official reading by a degree or two. Asked for the same span again, it answers from the first
 * ask (a request still under way is shared, a failed one is forgotten). The map is shared, so it is read-only.
 */
export function dailyHighs(station: Station, from: string, to: string): Promise<ReadonlyMap<string, number>> {
  const key = `${station.id} ${from} ${to}`;
  const now = Date.now();
  const kept = spans.get(key);
  if (kept && kept.until > now) return kept.highs;

  spans.delete(key);
  if (spans.size >= MAX_SPANS) spans.delete(spans.keys().next().value!);
  const recent = Date.parse(to) > now - RECENT_DAYS * DAY_MS;
  const entry = { highs: fetchHighs(station, from, to), until: now + (recent ? RECENT_KEPT_MS : OLD_KEPT_MS) };
  spans.set(key, entry);
  entry.highs.catch(() => {
    if (spans.get(key) === entry) spans.delete(key);
  });
  return entry.highs;
}
