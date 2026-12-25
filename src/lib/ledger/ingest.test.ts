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
  };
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
        if (method === "eth_blockNumber") return toHex(node.head);
        if (method === "eth_getLogs") {
          const from = Number(p[0].fromBlock);
          const to = Number(p[0].toBlock);
          node.getLogs.push({ from, to });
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
const { chain, mandateAddress } = await import("../chain/config");
const { catchUp, pollChain } = await import("./ingest");

const globals = globalThis as { awningScan?: Record<string, unknown> };
vi.setConfig({ testTimeout: 60_000 });
process.env.AWNING_DATA_DIR = "memory://ingest";

// A new serverless instance: nothing remembered in memory.
function coldStart() {
  Object.assign(globals.awningScan ?? {}, { to: null, saved: null, overwrite: false, at: 0, running: null });
}

beforeEach(async () => {
  Object.assign(node, { head: 0n, events: [], hidden: new Set(), delayMs: 0, getLogs: [], failLogsAt: null });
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
const events = (blocks: number[]) => blocks.map((block, n) => ({ block, n }));

describe("where a cold instance starts", () => {
  it("reads one range, not the whole gap, when a position is saved", async () => {
    node.head = 5_400_000n;
    await save(5_397_000);
    await pollChain();
    expect(node.getLogs).toEqual([{ from: 5_397_000, to: 5_400_000 }]);
  });

  it("starts from the newest stored event when nothing is saved, as before", async () => {
    const db = await getDb();
    await db.insert(ledger).values({ id: "0x1:0", owner: "0x1", kind: "Rejected", args: {}, blockNumber: 3_000, txHash: "0x1", at: new Date() });
    node.head = 12_050n;
    await pollChain();
    expect(node.getLogs[0].from).toBe(3_000);
  });

  it("takes the later of the saved position and the newest stored event", async () => {
    node.head = 30_000n;
    node.events = events([20_000]);
    await pollChain();
    coldStart();
    node.getLogs = [];
    await save(9_000);
    await pollChain({ fresh: true });
    expect(node.getLogs[0].from).toBe(20_000);
  });

  it("ignores a position saved for another chain or another mandate", async () => {
    node.head = 12_000n;
    await save(11_000, { chainId: chain.id + 1, mandate: key().mandate });
    await save(11_500, { chainId: chain.id, mandate: "0x00000000000000000000000000000000000000ff" });
    await pollChain();
    expect(node.getLogs[0].from).toBe(0);
  });

  it("starts again from zero and overwrites a saved position beyond the head of a restarted local chain", async () => {
    node.head = 100n;
    await save(9_999_999);
    await pollChain();
    expect(node.getLogs[0].from).toBe(0);
    expect(await saved()).toBe(0);
  });
});

describe("what is saved", () => {
  it("trails the block read by 100, and an event in those blocks is read again", async () => {
    node.head = 10_000n;
    node.events = events([9_950]);
    node.hidden = new Set([0]); // a node that answers behind the block number it reported
    await pollChain();
    expect(await rows()).toHaveLength(0);
    expect(await saved()).toBe(9_900);

    coldStart();
    node.head = 10_010n;
    node.hidden = new Set();
    await pollChain({ fresh: true });
    expect(node.getLogs.at(-1)!.from).toBe(9_900);
    expect(await rows()).toHaveLength(1);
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

    await catchUp();
    expect(node.getLogs).toHaveLength(2);
    expect(await saved()).toBe(4_899);
    expect((await rows()).map((r) => r.blockNumber)).toEqual([1_000]);

    vi.restoreAllMocks();
    coldStart();
    node.getLogs = [];
    await pollChain({ fresh: true });
    expect(node.getLogs[0].from).toBe(4_899);
    expect(await rows()).toHaveLength(3);
  });

  it("never moves back, whichever instance writes last", async () => {
    node.head = 300n;
    await save(5_000);
    Object.assign(globals.awningScan!, { to: 100n });
    await pollChain();
    expect(await saved()).toBe(5_000);
  });

  it("is not written on every refresh", async () => {
    node.head = 10_000n;
    await pollChain();
    const db = await getDb();
    const insert = vi.spyOn(db, "insert");
    for (let i = 0; i < 5; i++) {
      node.head += 20n;
      await pollChain({ fresh: true });
    }
    expect(insert.mock.calls.filter(([table]) => table === scanState)).toHaveLength(0);
    node.head += 1_200n;
    await pollChain({ fresh: true });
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

    await expect(pollChain()).resolves.toBeUndefined();
    expect((await rows()).map((r) => r.blockNumber)).toEqual([2_000, 9_000, 19_000]);
    expect(log).toHaveBeenCalledWith("could not save the scan position", expect.any(Error));
  });
});

describe("the wait", () => {
  it("a visitor's request returns within its bound when the gap is long, and a later pass carries on", async () => {
    node.head = 5_000_000n; // 1,000 chunks
    node.delayMs = 5;
    const started = Date.now();
    await pollChain({ budgetMs: 300 });
    expect(Date.now() - started).toBeLessThan(2_000);
    const first = node.getLogs.length;
    expect(first).toBeGreaterThan(5);
    expect(first).toBeLessThan(1_000);

    // The saved position let the next pass pick up where this one stopped.
    coldStart();
    node.getLogs = [];
    await pollChain({ fresh: true, budgetMs: 300 });
    expect(node.getLogs[0].from).toBeGreaterThan((first - 2) * 5_000);
  });

  it("a request that joins a long walk already running returns within its bound", async () => {
    node.head = 5_000_000n;
    node.delayMs = 5;
    const walk = pollChain({ fresh: true, budgetMs: 1_500 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const started = Date.now();
    await pollChain({ budgetMs: 200 });
    expect(Date.now() - started).toBeLessThan(1_500);
    const joinedFresh = Date.now();
    await pollChain({ fresh: true, budgetMs: 200 });
    expect(Date.now() - joinedFresh).toBeLessThan(1_500);
    await walk;
  });

  it("a fresh caller near the head sees its own transaction, even when a read began before it", async () => {
    node.head = 10_000n;
    await pollChain();
    node.delayMs = 40;
    const earlier = pollChain({ fresh: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    node.head = 10_001n;
    node.events = events([10_001]);
    await pollChain({ fresh: true });
    await earlier;
    expect((await rows()).map((r) => r.blockNumber)).toEqual([10_001]);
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
    await pollChain({ budgetMs: 60_000 });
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
      await catchUp({ fresh: true, budgetMs: 60 });
      await (globals.awningScan!.running as Promise<void> | null)?.catch(() => {});
    }
    node.failLogsAt = null;
    node.delayMs = 0;
    vi.restoreAllMocks();
    coldStart();
    await pollChain({ fresh: true, budgetMs: 60_000 });
    const pieces = await rows();

    expect(pieces).toEqual(whole);
  });

  it("stops at its budget over a 1,082-chunk gap, saves, and a second call resumes without duplicates", async () => {
    node.head = 5_410_000n;
    node.events = events([100, 2_000_000, 5_409_999]);
    node.delayMs = 2;
    await pollChain({ budgetMs: 400 });
    const done = node.getLogs.length;
    expect(done).toBeLessThan(1_082);
    expect(await saved()).toBeGreaterThan(0);
    coldStart();
    await pollChain({ fresh: true, budgetMs: 400 });
    expect(node.getLogs[done].from).toBeLessThanOrEqual(node.getLogs[done - 1].to + 1);
    node.delayMs = 0;
    coldStart();
    await pollChain({ fresh: true, budgetMs: 60_000 });
    expect(await rows()).toHaveLength(3);
  });
});
