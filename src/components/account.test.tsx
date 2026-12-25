// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AccountProvider, useAccount } from "./account";

const route = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("next/navigation", () => ({ usePathname: () => route.pathname }));
vi.mock("@/lib/chain/device", () => ({
  deviceAddress: () => "0x00000000000000000000000000000000000000aa",
  sessionToken: async () => "test-token",
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let fetches: number;
let root: Root;

function Probe() {
  useAccount();
  return null;
}

// A fresh SWR cache per test, so one test's data does not stand in for another's first fetch.
const freshCache = () => new Map();

const mount = () =>
  act(async () =>
    root.render(createElement(SWRConfig, { value: { provider: freshCache } }, createElement(AccountProvider, null, createElement(Probe)))),
  );

// Moves the clock and lets the stubbed fetch settle, the way the browser would between ticks.
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

// Client-side navigation: the provider stays mounted, only the route changes.
const goto = async (pathname: string) => {
  route.pathname = pathname;
  await mount();
};

beforeEach(async () => {
  vi.useFakeTimers();
  fetches = 0;
  route.pathname = "/";
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      fetches++;
      return { ok: true, json: async () => ({ covers: [], activity: [] }) };
    }),
  );
  root = createRoot(document.createElement("div"));
  await mount();
  await wait(100);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("a page that shows no account fetches once and then stays quiet", async () => {
  await wait(60_000);
  expect(fetches).toBe(1);
});

test("/app and /agent keep polling every 5 seconds", async () => {
  for (const path of ["/app", "/agent"]) {
    await goto(path);
    const before = fetches;
    await wait(60_000);
    expect(fetches - before).toBe(12);
  }
});

test("walking from the landing page into /app starts the interval again", async () => {
  await wait(30_000);
  expect(fetches).toBe(1);
  await goto("/app");
  const before = fetches;
  await wait(15_000);
  expect(fetches - before).toBeGreaterThanOrEqual(3);
});

test("leaving /app stops the interval", async () => {
  await goto("/app");
  await wait(10_000);
  await goto("/proof");
  const before = fetches;
  await wait(60_000);
  expect(fetches).toBe(before);
});

test("focus and reconnect still refresh a quiet page, and /app keeps its interval afterwards", async () => {
  await wait(10_000);
  expect(fetches).toBe(1);
  await act(async () => void window.dispatchEvent(new Event("focus")));
  await wait(0);
  expect(fetches).toBe(2);

  await wait(10_000);
  await act(async () => void window.dispatchEvent(new Event("online")));
  await wait(0);
  expect(fetches).toBe(3);
  await wait(60_000);
  expect(fetches).toBe(3);

  await goto("/app");
  const before = fetches;
  await wait(30_000);
  expect(fetches - before).toBeGreaterThanOrEqual(6);
});
