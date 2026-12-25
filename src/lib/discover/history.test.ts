import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Station } from "../weather/stations";

const station = (id: string): Station => ({ id, name: id, latitude: 30, longitude: -97, timezone: "America/Chicago" });

/** An archive that answers every request with a high of 70 for each day asked about. */
function archive(failFirst = 0) {
  let failed = 0;
  return vi.fn(async (url: URL) => {
    if (failed < failFirst) {
      failed++;
      return new Response("no", { status: 500 });
    }
    const start = Date.parse(url.searchParams.get("start_date")!);
    const end = Date.parse(url.searchParams.get("end_date")!);
    const time: string[] = [];
    for (let at = start; at <= end; at += 86_400_000) time.push(new Date(at).toISOString().slice(0, 10));
    return Response.json({ daily: { time, temperature_2m_max: time.map(() => 70) } });
  });
}

describe("dailyHighs", () => {
  let dailyHighs: typeof import("./history").dailyHighs;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-24T12:00:00Z"));
    vi.resetModules();
    ({ dailyHighs } = await import("./history"));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("asks the archive once for a span asked about twice, and once when asked at the same time", async () => {
    const fetcher = archive();
    vi.stubGlobal("fetch", fetcher);
    const [a, b] = await Promise.all([dailyHighs(station("KAUS"), "2025-12-23", "2026-12-23"), dailyHighs(station("KAUS"), "2025-12-23", "2026-12-23")]);
    await dailyHighs(station("KAUS"), "2025-12-23", "2026-12-23");
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(a).toBe(b);
    expect(a.size).toBe(366);
  });

  it("keeps a different station or span apart", async () => {
    const fetcher = archive();
    vi.stubGlobal("fetch", fetcher);
    await dailyHighs(station("KAUS"), "2026-01-01", "2026-01-10");
    await dailyHighs(station("KDEN"), "2026-01-01", "2026-01-10");
    await dailyHighs(station("KAUS"), "2026-01-01", "2026-01-11");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("forgets a failure, so the next ask goes back to the archive", async () => {
    vi.stubGlobal("setTimeout", (fn: () => void) => fn());
    const fetcher = archive(3);
    vi.stubGlobal("fetch", fetcher);
    await expect(dailyHighs(station("KAUS"), "2026-01-01", "2026-01-10")).rejects.toThrow();
    expect((await dailyHighs(station("KAUS"), "2026-01-01", "2026-01-10")).size).toBe(10);
  });

  it("asks again once a span that reaches the present is hours old, but not one from long ago", async () => {
    const fetcher = archive();
    vi.stubGlobal("fetch", fetcher);
    await dailyHighs(station("KAUS"), "2026-12-01", "2026-12-23");
    await dailyHighs(station("KAUS"), "2026-01-01", "2026-01-10");
    expect(fetcher).toHaveBeenCalledTimes(2);

    vi.setSystemTime(new Date("2026-12-24T16:00:00Z"));
    await dailyHighs(station("KAUS"), "2026-12-01", "2026-12-23");
    await dailyHighs(station("KAUS"), "2026-01-01", "2026-01-10");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("holds a bounded number of spans, dropping the oldest", async () => {
    const fetcher = archive();
    vi.stubGlobal("fetch", fetcher);
    const to = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString().slice(0, 10);
    for (let n = 1; n <= 40; n++) await dailyHighs(station("KAUS"), "2026-01-01", to(n));
    await dailyHighs(station("KAUS"), "2026-01-01", to(40));
    expect(fetcher).toHaveBeenCalledTimes(40);
    await dailyHighs(station("KAUS"), "2026-01-01", to(1));
    expect(fetcher).toHaveBeenCalledTimes(41);
  });
});
