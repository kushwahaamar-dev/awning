import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MarketSource } from "../hedge/match";

const CITIES = [
  { city: "Austin", code: "AUS" },
  { city: "Denver", code: "DEN" },
  { city: "Boston", code: "BOS" },
  { city: "Chicago", code: "CHI" },
];

const list: MarketSource = async () =>
  CITIES.map(({ city, code }) => ({ subject: { family: "temperature", city, cityCode: code } }) as never);

/** Counts what the sample asks the archive for. A city "fits" when the analysis lands on its level, which is stood in for here. */
async function sampleClicks(fits: boolean) {
  vi.resetModules();
  vi.doMock("../hedge/examples", () => ({ coldSpots: async () => CITIES.map(({ city }) => ({ city, level: 40 })) }));
  vi.doMock("./analyze", async (original) => ({
    ...(await original<typeof import("./analyze")>()),
    analyze: () => ({
      finding: fits ? { direction: "below", threshold: 40, badDays: 30, days: 365, lossUsd: 300 } : null,
      days: [],
      reason: "stand-in",
    }),
  }));
  const archive = vi.fn(async (url: URL) => {
    const start = Date.parse(url.searchParams.get("start_date")!);
    const end = Date.parse(url.searchParams.get("end_date")!);
    const time: string[] = [];
    for (let at = start; at <= end; at += 86_400_000) time.push(new Date(at).toISOString().slice(0, 10));
    return Response.json({ daily: { time, temperature_2m_max: time.map((_, i) => 40 + (i % 30)) } });
  });
  vi.stubGlobal("fetch", archive);
  const { discover } = await import("./discover");

  await discover("Austin", null, list);
  const first = archive.mock.calls.length;
  await discover("Austin", null, list);
  return { first, second: archive.mock.calls.length - first };
}

describe("sample discovery", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.doUnmock("../hedge/examples");
    vi.doUnmock("./analyze");
  });

  it("best case: the first city fits, and a second click asks the archive for nothing", async () => {
    expect(await sampleClicks(true)).toEqual({ first: 4, second: 0 });
  });

  it("worst case: no city fits, and a second click asks the archive for nothing", async () => {
    // Four cities, then the fallback at Austin, which was already asked about.
    expect(await sampleClicks(false)).toEqual({ first: 16, second: 0 });
  });
});
