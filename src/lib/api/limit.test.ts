import { afterEach, beforeEach, expect, test, vi } from "vitest";

// What would be paid for, counted instead of called.
const paid = vi.hoisted(() => ({ speak: 0, transcribe: 0, interpret: 0 }));
vi.mock("@/lib/voice", () => ({
  voiceEnabled: () => true,
  speak: async () => (paid.speak++, new ReadableStream()),
  transcribe: async () => (paid.transcribe++, "hello"),
}));
vi.mock("@/lib/hedge/interpret", () => ({ interpret: async () => (paid.interpret++, { status: "unlisted" }) }));
vi.mock("@/lib/hedge/catalog", () => ({ getCatalog: async () => [] }));
vi.mock("@/lib/gemini/lastGood", () => ({ lastGoodMarkets: () => ({ list: [] }) }));

let limit: typeof import("./limit").limit;
let MAX_AUDIO_BYTES: number;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
  paid.speak = paid.transcribe = paid.interpret = 0;
  vi.resetModules();
  ({ limit, MAX_AUDIO_BYTES } = await import("./limit"));
});
afterEach(() => vi.useRealTimers());

const from = (headers: Record<string, string> = {}) => new Request("http://localhost/api/x", { method: "POST", headers });

test("the thirty-first speak in a minute is refused with a JSON 429 and a wait, and a minute later it is let through", async () => {
  for (let i = 0; i < 30; i++) expect(limit(from(), "speak")).toBeNull();
  vi.advanceTimersByTime(20_000);
  const refused = limit(from(), "speak")!;
  expect(refused.status).toBe(429);
  expect(refused.headers.get("retry-after")).toBe("40");
  expect((await refused.json()).error).toMatch(/minute/);
  vi.advanceTimersByTime(40_000);
  expect(limit(from(), "speak")).toBeNull();
});

test("each endpoint has its own count", () => {
  for (let i = 0; i < 20; i++) limit(from(), "interpret");
  expect(limit(from(), "interpret")?.status).toBe(429);
  expect(limit(from(), "listen")).toBeNull();
});

test("two visitors do not share a count", () => {
  for (let i = 0; i < 20; i++) limit(from({ "x-vercel-forwarded-for": "1.1.1.1" }), "interpret");
  expect(limit(from({ "x-vercel-forwarded-for": "1.1.1.1" }), "interpret")?.status).toBe(429);
  expect(limit(from({ "x-vercel-forwarded-for": "2.2.2.2" }), "interpret")).toBeNull();
});

test("addresses in one IPv6 /64 share a count, however they are written, and another /64 does not", () => {
  const same = ["2001:db8:1:2::1", "2001:0DB8:1:2:ffff:ffff:ffff:ffff", "[2001:db8:1:2:abcd::9]:443", "2001:db8:1:2::", "2001:db8:1:2:0:0:0:5"];
  for (let i = 0; i < 20; i++) limit(from({ "x-vercel-forwarded-for": same[i % same.length] }), "interpret");
  for (const address of same) expect(limit(from({ "x-vercel-forwarded-for": address }), "interpret")?.status).toBe(429);
  expect(limit(from({ "x-vercel-forwarded-for": "2001:db8:1:3::1" }), "interpret")).toBeNull();
  expect(limit(from({ "x-vercel-forwarded-for": "2001:db8::1" }), "interpret")).toBeNull();
});

test("an IPv4-mapped address counts as its IPv4 address", () => {
  for (let i = 0; i < 20; i++) limit(from({ "x-vercel-forwarded-for": "::ffff:9.9.9.9" }), "interpret");
  expect(limit(from({ "x-vercel-forwarded-for": "9.9.9.9" }), "interpret")?.status).toBe(429);
});

test("a forwarded-for the visitor sets loses to the one Vercel saw, and only its first entry counts without it", () => {
  for (let i = 0; i < 20; i++) limit(from({ "x-vercel-forwarded-for": "1.1.1.1", "x-forwarded-for": `6.6.6.${i}` }), "interpret");
  expect(limit(from({ "x-vercel-forwarded-for": "1.1.1.1", "x-forwarded-for": "7.7.7.7" }), "interpret")?.status).toBe(429);
  for (let i = 0; i < 20; i++) limit(from({ "x-forwarded-for": `3.3.3.3, 8.8.8.${i}` }), "listen");
  expect(limit(from({ "x-forwarded-for": "3.3.3.3, 5.5.5.5" }), "listen")?.status).toBe(429);
});

test("the day's speech is counted in characters, by everyone together, and starts again at midnight UTC", async () => {
  expect(limit(from({ "x-vercel-forwarded-for": "1.1.1.1" }), "speak", 800)).toBeNull();
  for (let i = 0; i < 9; i++) expect(limit(from({ "x-vercel-forwarded-for": `1.1.2.${i}` }), "speak", 800)).toBeNull();
  vi.advanceTimersByTime(1000);
  const refused = limit(from({ "x-vercel-forwarded-for": "4.4.4.4" }), "speak", 800)!;
  expect(refused.status).toBe(429);
  expect(refused.headers.get("retry-after")).toBe(String(12 * 3600 - 1));
  const { error } = await refused.json();
  expect(error).toMatch(/tomorrow/);
  expect(error).not.toMatch(/a minute/);
  vi.setSystemTime(new Date("2026-12-02T00:00:01Z"));
  expect(limit(from({ "x-vercel-forwarded-for": "4.4.4.4" }), "speak", 800)).toBeNull();
});

test("a request the visitor's limit refused does not use up the day", () => {
  for (let i = 0; i < 30; i++) limit(from(), "speak", 100);
  for (let i = 0; i < 50; i++) expect(limit(from(), "speak", 800)?.status).toBe(429);
  // 3,000 characters went through, so 5,000 are left, and only if the refused ones took nothing.
  expect(limit(from({ "x-vercel-forwarded-for": "2.2.2.2" }), "speak", 5_000)).toBeNull();
});

test("the day's calls are counted too", () => {
  for (let i = 0; i < 100; i++) expect(limit(from({ "x-vercel-forwarded-for": `1.1.1.${i}` }), "listen")).toBeNull();
  expect(limit(from({ "x-vercel-forwarded-for": "1.1.2.1" }), "listen")?.status).toBe(429);
});

test("the memory of visitors is bounded, and a full one does not forget anyone who is counting", () => {
  const at = (n: number) => from({ "x-vercel-forwarded-for": `10.${n >> 16}.${(n >> 8) & 255}.${n & 255}` });
  for (let i = 0; i < 30; i++) limit(at(0), "speak", 1);
  for (let n = 1; n < 5_000; n++) expect(limit(at(n), "speak", 1)).toBeNull();
  // Full, so a newcomer waits, and the one who was already at their limit is still at it.
  expect(limit(at(9_999), "speak", 1)?.status).toBe(429);
  expect(limit(at(0), "speak", 1)?.status).toBe(429);
  vi.advanceTimersByTime(61_000);
  expect(limit(at(9_999), "speak", 1)).toBeNull();
  expect(limit(at(0), "speak", 1)).toBeNull();
});

const routes = {
  "voice/speak": () => import("@/app/api/voice/speak/route"),
  "voice/listen": () => import("@/app/api/voice/listen/route"),
  interpret: () => import("@/app/api/interpret/route"),
};
const post = async (path: keyof typeof routes, init: RequestInit) => (await routes[path]()).POST(new Request("http://localhost/api/x", { method: "POST", ...init }));
const json = (body: unknown) => ({ headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
function audioForm(bytes: number) {
  const form = new FormData();
  form.set("audio", new Blob([new Uint8Array(bytes)], { type: "" }), "speech");
  return { body: form };
}

test("speak: a flood of 200 makes 30 paid calls, and the refused ones are JSON 429", async () => {
  const statuses = new Set<number>();
  for (let i = 0; i < 200; i++) statuses.add((await post("voice/speak", json({ text: "Buying it now." }))).status);
  expect([...statuses].sort()).toEqual([200, 429]);
  expect(paid.speak).toBe(30);
});

test("speak: the day's characters stop it before the visitor's minute does", async () => {
  for (let i = 0; i < 10; i++) expect((await post("voice/speak", { ...json({ text: "x".repeat(800) }), headers: { "content-type": "application/json", "x-vercel-forwarded-for": `1.1.1.${i}` } })).status).toBe(200);
  const res = await post("voice/speak", { ...json({ text: "x".repeat(800) }), headers: { "content-type": "application/json", "x-vercel-forwarded-for": "2.2.2.2" } });
  expect(res.status).toBe(429);
  expect(paid.speak).toBe(10);
});

test("listen: a flood of 200 makes 20 paid calls", async () => {
  for (let i = 0; i < 200; i++) await post("voice/listen", audioForm(1000));
  expect(paid.transcribe).toBe(20);
});

test("listen: a recording over the cap is a JSON 413 with no paid call, by its header or by its size, and one at the cap goes through", async () => {
  const byHeader = await post("voice/listen", { headers: { "content-length": String(MAX_AUDIO_BYTES + 1) }, body: "x" });
  expect(byHeader.status).toBe(413);
  expect((await byHeader.json()).error).toMatch(/too long/);
  const bySize = await post("voice/listen", audioForm(MAX_AUDIO_BYTES + 1));
  expect(bySize.status).toBe(413);
  expect(await bySize.json()).toHaveProperty("error");
  expect(paid.transcribe).toBe(0);
  expect((await post("voice/listen", audioForm(MAX_AUDIO_BYTES))).status).toBe(200);
  expect(paid.transcribe).toBe(1);
});

test("listen: an oversized or refused recording does not use up the day's calls", async () => {
  for (let i = 0; i < 50; i++) await post("voice/listen", audioForm(MAX_AUDIO_BYTES + 1));
  for (let i = 0; i < 20; i++) await post("voice/listen", audioForm(10));
  for (let i = 0; i < 50; i++) await post("voice/listen", audioForm(10));
  expect(paid.transcribe).toBe(20);
  expect(limit(from({ "x-vercel-forwarded-for": "2.2.2.2" }), "listen", 80)).toBeNull();
});

test("interpret: a flood of 200 makes 20 paid calls, and a malformed body makes none and counts for nothing", async () => {
  for (let i = 0; i < 50; i++) expect((await post("interpret", json({ turns: [] }))).status).toBe(400);
  for (let i = 0; i < 200; i++) await post("interpret", json({ turns: [{ role: "user", text: "rain on my patio" }] }));
  expect(paid.interpret).toBe(20);
});
