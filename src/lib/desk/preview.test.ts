import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixture from "../gemini/__fixtures__/events.json";
import { toMarket } from "../gemini/market";
import { rawEventSchema } from "../gemini/schema";
import { forecastBuckets } from "./forecast";

const austin = toMarket(rawEventSchema.parse(fixture.active[0]));
const another = (n: number) => ({ ...austin, ticker: `${austin.ticker}-${n}` });

const ensemble = { hourly: { temperature_2m_member0: [70, 78, 75], temperature_2m_member1: [71, 80, 74] } };
let reads: ReturnType<typeof vi.fn>;
let previewForecast: typeof import("./preview").previewForecast;

// The reuse lives at module level, so each test loads a fresh copy.
beforeEach(async () => {
  vi.resetModules();
  ({ previewForecast } = await import("./preview"));
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-13T12:00:00Z"));
  reads = vi.fn(async () => Response.json(ensemble));
  vi.stubGlobal("fetch", reads);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("previewForecast", () => {
  it("reads the ensemble once for ten slider moves, where the paid read does it ten times", async () => {
    for (let i = 0; i < 10; i++) await previewForecast(austin);
    expect(reads).toHaveBeenCalledTimes(1);

    reads.mockClear();
    for (let i = 0; i < 10; i++) await forecastBuckets(austin);
    expect(reads).toHaveBeenCalledTimes(10);
  });

  it("shares one request between callers that ask while it is in flight", async () => {
    const [a, b] = await Promise.all([previewForecast(austin), previewForecast(austin)]);
    expect(a).toBe(b);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("reads again once five minutes have passed", async () => {
    await previewForecast(austin);
    vi.advanceTimersByTime(4 * 60_000);
    await previewForecast(austin);
    expect(reads).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    await previewForecast(austin);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("forgets a failed read", async () => {
    reads.mockImplementationOnce(async () => new Response("down", { status: 503 }));
    await expect(previewForecast(austin)).rejects.toThrow("503");
    await expect(previewForecast(austin)).resolves.toMatchObject({ members: 2 });
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("keeps a bounded number of markets", async () => {
    await previewForecast(austin);
    for (let n = 0; n < 60; n++) await previewForecast(another(n));
    reads.mockClear();
    await previewForecast(austin);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("hands out a frozen result, so one caller cannot change what another sees", async () => {
    const forecast = await previewForecast(austin);
    expect(Object.isFrozen(forecast)).toBe(true);
    expect(Object.isFrozen(forecast.probability)).toBe(true);
  });
});

describe("the paid forecast", () => {
  it("never goes through the preview, so what is sold is read fresh", () => {
    const sold = readFileSync(new URL("../../app/api/desk/forecast/route.ts", import.meta.url), "utf8");
    expect(sold).toContain("forecastBuckets(market)");
    expect(sold).not.toContain("preview");
  });
});
