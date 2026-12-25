import { and, asc, eq } from "drizzle-orm";
import { encodeAbiParameters, encodeEventTopics, pad, toHex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The stubbed node: a chain of `head` blocks with some events on it, and a count of what was asked of it.
const node = vi.hoisted(() => {
  process.env.NEXT_PUBLIC_MANDATE_ADDRESS = "0x00000000000000000000000000000000000000a1";
  process.env.NEXT_PUBLIC_POOL_ADDRESS = "0x00000000000000000000000000000000000000b2";
  return {
    head: 0n,
    events: [] as { block: number; n: number }[],
    hidden: new Set<number>(),
    delayMs: 0,
    getLogs: [] as { from: number; to: number }[],
    failLogsAt: null as number | null,
    local: true,
    /** Requests a second the endpoint accepts; more are refused, as the public one does. */
    limit: null as number | null,
    seen: [] as number[],
    starts: [] as number[],
  };
});

// Whether this is a local development chain is decided by the environment at import; the tests flip it.
vi.mock("../chain/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chain/config")>();
  return Object.defineProperty({ ...actual }, "isLocalChain", { get: () => node.local, enumerable: true });
});

vi.mock("../chain/server", async () => {
  const { createPublicClient, custom } = await import("viem");
  const { chain } = await import("../chain/config");
  const { awningPoolAbi } = await import("../chain/abi");
  const pool = process.env.NEXT_PUBLIC_POOL_ADDRESS!;
  const owner = (n: number) => pad(toHex(1000 + (n % 5)), { size: 20 });
  const logOf = ({ block, n }: { block: number; n: number }) => ({
    address: pool,
    blockNumber: toHex(block),
    blockHash: pad(toHex(block), { size: 32 }),
    transactionHash: pad(toHex(n + 1), { size: 32 }),
    transactionIndex: "0x0",
    logIndex: toHex(n % 3),
    removed: false,
    topics: encodeEventTopics({ abi: awningPoolAbi, eventName: "Rejected", args: { hedgeId: pad(toHex(n), { size: 32 }), owner: owner(n) } }),
    data: encodeAbiParameters([{ type: "uint256" }], [BigInt(n) * 1_000_000n]),
  });
  const transport = custom(
    {
      async request({ method, params }) {
        const p = params as [Record<string, string>];
        if (node.limit !== null) {
          const now = Date.now();
          node.seen = node.seen.filter((at) => now - at < 1_000);
          if (node.seen.length >= node.limit) throw new Error("Request exceeds defined limit");
          node.seen.push(now);
        }
        if (method === "eth_blockNumber") return toHex(node.head);
        if (method === "eth_getLogs") {
          const from = Number(p[0].fromBlock);
          const to = Number(p[0].toBlock);
          node.getLogs.push({ from, to });
          node.starts.push(Date.now());
          if (node.delayMs) await new Promise((resolve) => setTimeout(resolve, node.delayMs));
          if (node.failLogsAt === node.getLogs.length) throw new Error("rpc down");
          return node.events.filter((e) => e.block >= from && e.block <= to && !node.hidden.has(e.n)).map(logOf);
        }
        if (method === "eth_getBlockByNumber") {
          return { number: p[0] as unknown as string, hash: pad("0x1", { size: 32 }), timestamp: toHex(1_700_000_000 + Number(p[0])), transactions: [] };
        }
        throw new Error(`unexpected RPC method ${method}`);
      },
    },
    { retryCount: 0 },
  );
  return { publicClient: createPublicClient({ chain, transport }) };
});

const { getDb, ledger, scanState } = await import("../db");
const { publicClient } = await import("../chain/server");
const { chain, mandateAddress } = await import("../chain/config");
const { BACKGROUND, VISITOR_BUDGET_MS, VISITOR_CHUNKS, catchUp, pollChain } = await import("./ingest");

const globals = globalThis as { awningScan?: Record<string, unknown> };
vi.setConfig({ testTimeout: 60_000 });
process.env.AWNING_DATA_DIR = "memory://ingest";

// A new serverless instance: nothing remembered in memory.
function coldStart() {
  Object.assign(globals.awningScan ?? {}, { to: null, saved: null, overwrite: false, at: 0, running: null });
}

beforeEach(async () => {
  // A read that outlived its caller's budget must be over before the next test starts.
  await (globals.awningScan?.running as Promise<void> | null)?.catch(() => {});
  Object.assign(node, { head: 0n, events: [], hidden: new Set(), delayMs: 0, getLogs: [], failLogsAt: null, local: true, limit: null, seen: [], starts: [] });
  coldStart();
  const db = await getDb();
  await db.delete(ledger);
  await db.delete(scanState);
});

afterEach(() => vi.restoreAllMocks());

const key = () => ({ chainId: chain.id, mandate: mandateAddress.toLowerCase() });
const saved = async () => {
  const db = await getDb();
  const [row] = await db.select().from(scanState).where(and(eq(scanState.chainId, key().chainId), eq(scanState.mandate, key().mandate)));
  return row?.scannedTo ?? null;
};
const save = async (scannedTo: number, k: { chainId: number; mandate: string } = key()) => {
  const db = await getDb();
  await db.insert(scanState).values({ ...k, scannedTo }).onConflictDoUpdate({ target: [scanState.chainId, scanState.mandate], set: { scannedTo } });
};
const rows = async () => {
  const db = await getDb();
  return db.select().from(ledger).orderBy(asc(ledger.id));
};
// Any number of chunks, as the background pass reads them, but not paced.
const long = { maxChunks: Infinity };
const events = (blocks: number[]) => blocks.map((block, n) => ({ block, n }));

describe("where a cold instance starts", () => {
  it("reads one range, not the whole gap, when a position is saved", async () => {
    node.head = 5_400_000n;
    await save(5_397_000);
    await pollChain(long);
    expect(node.getLogs).toEqual([{ from: 5_397_000, to: 5_400_000 }]);
  });

  it("starts from the newest stored event when nothing is saved, as before", async () => {
    const db = await getDb();
    await db.insert(ledger).values({ id: "0x1:0", owner: "0x1", kind: "Rejected", args: {}, blockNumber: 3_000, txHash: "0x1", at: new Date() });
    node.head = 12_050n;
    await pollChain(long);
    expect(node.getLogs[0].from).toBe(3_000);
  });

  it("takes the later of the saved position and the newest stored event", async () => {
    node.head = 30_000n;
    node.events = events([20_000]);
    await pollChain(long);
    coldStart();
    node.getLogs = [];
    await save(9_000);
    await pollChain({ fresh: true, ...long });
    expect(node.getLogs[0].from).toBe(20_000);
  });

  it("ignores a position saved for another chain or another mandate", async () => {
    node.head = 12_000n;
    await save(11_000, { chainId: chain.id + 1, mandate: key().mandate });
    await save(11_500, { chainId: chain.id, mandate: "0x00000000000000000000000000000000000000ff" });
    await pollChain(long);
    expect(node.getLogs[0].from).toBe(0);
  });

  it("starts again from zero and overwrites a saved position beyond the head of a restarted local chain", async () => {
    node.head = 100n;
    await save(9_999_999);
    await pollChain(long);
    expect(node.getLogs[0].from).toBe(0);
    expect(await saved()).toBe(0);
  });
});

describe("what is saved", () => {
  it("trails the block read by 2,000, and an event in those blocks is read again", async () => {
    node.head = 10_000n;
    node.events = events([9_950]);
    node.hidden = new Set([0]); // a node that answers behind the block number it reported
    await pollChain(long);
    expect(await rows()).toHaveLength(0);
    expect(await saved()).toBe(8_000);

    coldStart();
    node.head = 10_010n;
    node.hidden = new Set();
    await pollChain({ fresh: true, ...long });
    expect(node.getLogs.at(-1)!.from).toBe(8_000);
    expect(await rows()).toHaveLength(1);
  });

  it("keeps the wait and the margin the design relies on", () => {
    expect(VISITOR_BUDGET_MS).toBe(3_000);
    expect(BACKGROUND).toEqual({ budgetMs: 120_000, maxChunks: Infinity, paceMs: 500 });
    expect(VISITOR_CHUNKS).toBe(2);
  });

  it("is saved only after the chunk is stored", async () => {
    node.head = 14_999n;
    node.events = events([1_000, 6_000, 11_000]);
    const db = await getDb();
    const insert = db.insert.bind(db);
    let stored = 0;
    vi.spyOn(db, "insert").mockImplementation(((table: unknown) => {
      if (table === ledger && ++stored === 2) throw new Error("database went away");
      return insert(table as never);
    }) as never);
    vi.spyOn(console, "error").mockImplementation(() => {});

    await catchUp(long);
    expect(node.getLogs).toHaveLength(2);
    expect(await saved()).toBe(2_999);
    expect((await rows()).map((r) => r.blockNumber)).toEqual([1_000]);

    vi.restoreAllMocks();
    coldStart();
    node.getLogs = [];
    await pollChain({ fresh: true, ...long });
    expect(node.getLogs[0].from).toBe(2_999);
    expect(await rows()).toHaveLength(3);
  });

  it("never moves back, whichever instance writes last", async () => {
    node.head = 300n;
    await save(5_000);
    Object.assign(globals.awningScan!, { to: 100n });
    await pollChain(long);
    expect(await saved()).toBe(5_000);
  });

  it("is not written on every refresh", async () => {
    node.head = 10_000n;
    await pollChain(long);
    const db = await getDb();
    const insert = vi.spyOn(db, "insert");
    for (let i = 0; i < 5; i++) {
      node.head += 20n;
      await pollChain({ fresh: true, ...long });
    }
    expect(insert.mock.calls.filter(([table]) => table === scanState)).toHaveLength(0);
    node.head += 1_200n;
    await pollChain({ fresh: true, ...long });
    expect(insert.mock.calls.filter(([table]) => table === scanState)).toHaveLength(1);
  });

  it("keeps the ledger when a save fails, and does not fail the read", async () => {
    node.head = 20_000n;
    node.events = events([2_000, 9_000, 19_000]);
    const db = await getDb();
    const insert = db.insert.bind(db);
    vi.spyOn(db, "insert").mockImplementation(((table: unknown) => {
      if (table === scanState) throw new Error("cannot save");
      return insert(table as never);
    }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(pollChain(long)).resolves.toBeUndefined();
    expect((await rows()).map((r) => r.blockNumber)).toEqual([2_000, 9_000, 19_000]);
    expect(log).toHaveBeenCalledWith("could not save the scan position", expect.any(Error));
  });
});

describe("the wait", () => {
  it("a visitor's request returns within its bound when the gap is long, and a later pass carries on", async () => {
    node.head = 5_000_000n; // 1,000 chunks
    node.delayMs = 5;
    const started = Date.now();
    await pollChain({ budgetMs: 300, ...long });
    expect(Date.now() - started).toBeLessThan(2_000);
    const first = node.getLogs.length;
    expect(first).toBeGreaterThan(5);
    expect(first).toBeLessThan(1_000);

    // The saved position let the next pass pick up where this one stopped.
    coldStart();
    node.getLogs = [];
    await pollChain({ fresh: true, budgetMs: 300, ...long });
    expect(node.getLogs[0].from).toBeGreaterThan((first - 2) * 5_000);
  });

  it("a request that joins a long walk already running returns within its bound", async () => {
    node.head = 5_000_000n;
    node.delayMs = 5;
    const walk = pollChain({ fresh: true, budgetMs: 1_500, ...long });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const started = Date.now();
    await pollChain({ budgetMs: 200, ...long });
    expect(Date.now() - started).toBeLessThan(1_500);
    const joinedFresh = Date.now();
    await pollChain({ fresh: true, budgetMs: 200, ...long });
    expect(Date.now() - joinedFresh).toBeLessThan(1_500);
    await walk;
  });

  it("a fresh caller near the head sees its own transaction, even when a read began before it", async () => {
    node.head = 10_000n;
    await pollChain(long);
    node.delayMs = 40;
    const earlier = pollChain({ fresh: true, ...long });
    await new Promise((resolve) => setTimeout(resolve, 10));
    node.head = 10_001n;
    node.events = events([10_001]);
    await pollChain({ fresh: true, ...long });
    await earlier;
    expect((await rows()).map((r) => r.blockNumber)).toEqual([10_001]);
  });
});

describe("the endpoint's allowance", () => {
  it("a visitor with a 1,082-chunk backlog makes at most 2 getLogs, fresh or not", async () => {
    node.head = 5_410_000n;
    await pollChain();
    expect(node.getLogs.length).toBeLessThanOrEqual(2);
    coldStart();
    node.getLogs = [];
    await pollChain({ fresh: true });
    expect(node.getLogs.length).toBeLessThanOrEqual(2);
    expect(node.getLogs.length).toBeGreaterThan(0);
  });

  it("the background pass starts a chunk at most every 500 ms, so about 240 in its 120 s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      node.head = 5_410_000n;
      const pass = catchUp({ fresh: true, ...BACKGROUND });
      await vi.advanceTimersByTimeAsync(BACKGROUND.budgetMs + 1_000);
      await pass;
      const gaps = node.starts.slice(1).map((at, i) => at - node.starts[i]);
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(500);
      expect(node.getLogs.length).toBeGreaterThan(200);
      expect(node.getLogs.length).toBeLessThanOrEqual(242);
    } finally {
      vi.useRealTimers();
    }
  });

  it("needs no pause when one chunk is enough", async () => {
    node.head = 4_000n;
    const started = Date.now();
    await catchUp({ fresh: true, ...BACKGROUND });
    expect(node.getLogs).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(450);
  });

  it("a visitor who finds a far-behind walk running answers at once, and a fresh one waits only up to its bound", async () => {
    node.head = 5_410_000n;
    node.delayMs = 20;
    const walk = catchUp({ fresh: true, ...BACKGROUND, budgetMs: 2_000, paceMs: 100 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    let began = Date.now();
    await pollChain({ budgetMs: 3_000 });
    expect(Date.now() - began).toBeLessThan(150);
    began = Date.now();
    await pollChain({ fresh: true, budgetMs: 300 });
    expect(Date.now() - began).toBeGreaterThanOrEqual(250);
    expect(Date.now() - began).toBeLessThan(1_000);
    await walk;
  });

  it("a refusal for the limit ends the pass and keeps what was saved and stored", async () => {
    node.head = 50_000n;
    node.events = events([100, 7_000]);
    node.failLogsAt = 3;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await catchUp({ fresh: true, ...long });
    expect(node.getLogs).toHaveLength(3);
    expect(log).toHaveBeenCalledWith("could not read new events from the chain", expect.any(Error));
    expect(await saved()).toBe(7_999);
    expect((await rows()).map((r) => r.blockNumber)).toEqual([100, 7_000]);
  });

  // The account page reads the chain right after catching up. With the walk taking the whole allowance, that read is refused.
  it("account reads keep working beside a background walk, which an unpaced walk would starve", async () => {
    node.head = 5_410_000n;
    node.limit = 5;
    const walk = catchUp({ fresh: true, ...BACKGROUND, budgetMs: 4_500 });
    const failures: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 800));
      await catchUp();
      await publicClient.getBlockNumber({ cacheTime: 0 }).catch((error) => failures.push(error));
    }
    await walk;
    expect(failures).toEqual([]);

    // The same walk without pacing, as main reads, uses the allowance up and the read after it is refused.
    coldStart();
    node.seen = [];
    node.limit = 5;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await catchUp({ fresh: true, ...long });
    await expect(publicClient.getBlockNumber({ cacheTime: 0 })).rejects.toThrow("exceeds defined limit");
  });
});

describe("a head that goes backwards", () => {
  it("on a public chain reads nothing, changes nothing, and carries on with no gap when the head recovers", async () => {
    node.local = false;
    node.head = 50_000n;
    await pollChain(long);
    const before = await saved();
    expect(before).toBe(48_000);

    for (const head of [49_999n, 49_500n]) {
      node.head = head;
      node.getLogs = [];
      await pollChain({ fresh: true, ...long });
      expect(node.getLogs).toHaveLength(0);
      expect(await saved()).toBe(before);
    }

    node.head = 50_010n;
    node.events = events([50_005]);
    await pollChain({ fresh: true, ...long });
    expect(node.getLogs).toEqual([{ from: 50_001, to: 50_010 }]);
    expect(await rows()).toHaveLength(1);
  });

  it("on a local chain that restarted, starts again from zero and overwrites the saved position", async () => {
    node.head = 50_000n;
    await pollChain(long);
    expect(await saved()).toBe(48_000);
    node.head = 100n;
    node.getLogs = [];
    await pollChain({ fresh: true, ...long });
    expect(node.getLogs[0].from).toBe(0);
    expect(await saved()).toBe(0);
  });
});

describe("a fresh caller", () => {
  it("waits for the next read, not only for the one running", async () => {
    node.head = 10_000n;
    node.delayMs = 40;
    const running = pollChain({ fresh: true, ...long });
    await new Promise((resolve) => setTimeout(resolve, 10));
    node.head = 10_001n;
    node.events = events([10_001]);
    // Two callers whose transactions are newer than the running read: one starts the next, the other waits for it.
    const first = pollChain({ fresh: true, ...long });
    const second = pollChain({ fresh: true, ...long });
    await second;
    expect((await rows()).map((r) => r.blockNumber)).toEqual([10_001]);
    await Promise.all([running, first]);
  });

  it("reads once even when its budget is already spent", async () => {
    node.head = 4_000n;
    node.events = events([3_999]);
    await pollChain({ fresh: true, budgetMs: 0, ...long });
    await (globals.awningScan!.running as Promise<void> | null);
    expect(node.getLogs.length).toBeGreaterThan(0);
    expect((await rows()).map((r) => r.blockNumber)).toEqual([3_999]);
  });

  it("does not cause an unhandled rejection when the read fails after the caller gave up", async () => {
    const unhandled: unknown[] = [];
    const listen = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listen);
    try {
      node.head = 10_000n;
      node.delayMs = 60;
      node.failLogsAt = 1;
      const started = Date.now();
      await expect(pollChain({ fresh: true, budgetMs: 15, ...long })).resolves.toBeUndefined();
      expect(Date.now() - started).toBeLessThan(1_000);
      await (globals.awningScan!.running as Promise<void> | null)?.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listen);
    }
  });
});

describe("a walk that stops and carries on", () => {
  // Events spread over 60 chunks, some at the edges of a chunk.
  const spread = () => {
    const blocks = [0, 1, 4_999, 5_000, 5_001, 9_999, 10_000];
    for (let i = 0; i < 80; i++) blocks.push((i * 3_769 + 17) % 300_000);
    return blocks.sort((a, b) => a - b);
  };

  it("builds the same ledger, row for row, as one pass", async () => {
    node.head = 299_999n;
    node.events = events(spread());
    await pollChain({ budgetMs: 60_000, ...long });
    const whole = await rows();
    expect(whole.length).toBeGreaterThan(50);

    // An empty ledger, walked in pieces: cut short by the clock, by a failing node, and by new instances.
    const db = await getDb();
    await db.delete(ledger);
    await db.delete(scanState);
    coldStart();
    node.getLogs = [];
    node.delayMs = 4;
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Every third write of events fails too, which is a chunk read but not stored.
    const insert = db.insert.bind(db);
    let writes = 0;
    vi.spyOn(db, "insert").mockImplementation(((table: unknown) => {
      if (table === ledger && ++writes % 3 === 0) throw new Error("database went away");
      return insert(table as never);
    }) as never);
    for (let pass = 0; pass < 80 && (node.getLogs.at(-1)?.to ?? 0) < 299_999; pass++) {
      node.failLogsAt = pass % 3 === 2 ? node.getLogs.length + 3 : null;
      if (pass % 2 === 0) coldStart();
      await catchUp({ fresh: true, budgetMs: 60, ...long });
      await (globals.awningScan!.running as Promise<void> | null)?.catch(() => {});
    }
    node.failLogsAt = null;
    node.delayMs = 0;
    vi.restoreAllMocks();
    coldStart();
    await pollChain({ fresh: true, budgetMs: 60_000, ...long });
    const pieces = await rows();

    expect(pieces).toEqual(whole);
  });

  it("stops at its budget over a 1,082-chunk gap, saves, and a second call resumes without duplicates", async () => {
    node.head = 5_410_000n;
    node.events = events([100, 2_000_000, 5_409_999]);
    node.delayMs = 2;
    await pollChain({ budgetMs: 400, ...long });
    const done = node.getLogs.length;
    expect(done).toBeLessThan(1_082);
    expect(await saved()).toBeGreaterThan(0);
    coldStart();
    await pollChain({ fresh: true, budgetMs: 400, ...long });
    expect(node.getLogs[done].from).toBeLessThanOrEqual(node.getLogs[done - 1].to + 1);
    node.delayMs = 0;
    coldStart();
    await pollChain({ fresh: true, budgetMs: 60_000, ...long });
    expect(await rows()).toHaveLength(3);
  });
});
