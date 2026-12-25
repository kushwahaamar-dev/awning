import { beforeEach, expect, it, vi } from "vitest";

const steps = vi.hoisted(() => ({ order: [] as string[], chain: [] as unknown[] }));

vi.mock("next/server", () => ({ after: vi.fn() }));
vi.mock("./covers/service", () => ({ settleOpenCovers: async () => void steps.order.push("settle") }));
vi.mock("./agent/standing", () => ({ runStanding: async () => void steps.order.push("standing") }));
vi.mock("./odds", () => ({ recordOdds: async () => void steps.order.push("odds") }));
vi.mock("./gemini/lastGood", () => ({ keepListings: async () => void steps.order.push("listings") }));
vi.mock("./ledger/ingest", () => ({
  BACKGROUND: { budgetMs: 120_000, maxChunks: Infinity, paceMs: 500 },
  catchUp: async (options: unknown) => {
    steps.order.push("chain");
    steps.chain.push(options);
  },
}));

const { tick } = await import("./tick");

beforeEach(() => Object.assign(steps, { order: [], chain: [] }));

it("settles covers first and reads the chain last, with the background budget", async () => {
  await tick("http://localhost");
  expect(steps.order).toEqual(["settle", "standing", "odds", "listings", "chain"]);
  expect(steps.chain).toEqual([{ fresh: true, budgetMs: 120_000, maxChunks: Infinity, paceMs: 500 }]);
});
