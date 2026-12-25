import { parseEventLogs, type Hex, type Log } from "viem";
import { awningMandateAbi, awningPoolAbi } from "../chain/abi";
import { BLOCK_REASONS, chain, deployBlock, fromUnits, mandateAddress, poolAddress } from "../chain/config";
import { publicClient } from "../chain/server";
import { getDb, ledger, scanState } from "../db";
import { streamIsFeeding } from "./source";
import { and, desc, eq, sql } from "drizzle-orm";

export type RawLog = Pick<Log<bigint, number, false>, "address" | "topics" | "data" | "blockNumber" | "transactionHash" | "logIndex">;

const ACTIONS = ["DrawFloat", "OpenHedge"] as const;
const OUTCOMES = ["None", "Open", "Paid", "Expired", "Refunded"] as const;
const DOLLAR_FIELDS = new Set(["amount", "premium", "maxPayout", "payout", "refunded", "drawnToday", "floatDailyCap", "premiumPerHedgeCap", "premiumPeriodCap", "approvalThreshold"]);

// The pool is also a share token, so it emits plenty that isn't about cover. These are the events that are.
const POOL_EVENTS = awningPoolAbi.filter((item) => item.type === "event" && ["Offered", "Rejected", "ClaimedUnresolved"].includes(item.name));

/** Turns event arguments into plain JSON: dollars instead of token units, names instead of enum numbers. */
function readable(name: string, args: Record<string, unknown>) {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key === "owner") continue;
    if (key === "reason") out.reason = BLOCK_REASONS[value as number];
    else if (key === "action") out.action = ACTIONS[value as number];
    else if (key === "outcome") out.outcome = OUTCOMES[value as number];
    else if (typeof value === "bigint") out[key] = DOLLAR_FIELDS.has(key) ? fromUnits(value) : Number(value);
    else out[key] = value as string | boolean;
  }
  return { kind: name, args: out };
}

/**
 * Stores mandate and pool events. Safe to call with logs it has seen before, which matters because
 * QuickNode Streams redelivers on retry and the local poller overlaps on restart.
 */
export async function ingest(logs: RawLog[], timestamps: Map<bigint, number>, via: "stream" | "chain" = "chain") {
  // Every event kept here is about one owner; anything else (EIP-712 housekeeping) isn't ledger material.
  const events = parseEventLogs({ abi: [...awningMandateAbi, ...POOL_EVENTS], logs: logs as Log[] }).flatMap((event) => {
    const args = event.args as Record<string, unknown>;
    return typeof args.owner === "string" ? [{ ...event, args }] : [];
  });
  if (events.length === 0) return 0;

  const rows = events.map((event) => ({
    id: `${event.transactionHash}:${event.logIndex}`,
    owner: (event.args.owner as string).toLowerCase(),
    ...readable(event.eventName, event.args),
    blockNumber: Number(event.blockNumber),
    txHash: event.transactionHash as Hex,
    at: new Date((timestamps.get(event.blockNumber!) ?? Date.now() / 1000) * 1000),
    via,
  }));

  const db = await getDb();
  await db.insert(ledger).values(rows).onConflictDoNothing();
  return rows.length;
}

const CHUNK = 5_000n;
// Pages refresh every few seconds and each refresh asks for new events. A public RPC endpoint
// stops answering if every one of those becomes a request, so reads are shared and spaced out.
const MIN_GAP_MS = 2_000;
/** The most a visitor's request waits for the chain to be read, joining a walk already running or not. */
export const VISITOR_BUDGET_MS = 3_000;
/** How long one background pass may keep walking. A backlog the pass can't finish is carried on by the next. */
export const BACKGROUND_BUDGET_MS = 180_000;
// The saved position trails the block just read, so a node that answers a few blocks behind is read again.
const SAVE_LAG = 100n;
// One write per this many blocks of progress, not one per refresh.
const SAVE_EVERY = 1_000n;

type Scan = { to: bigint | null; saved: bigint | null; overwrite: boolean; at: number; running: Promise<void> | null };
const globals = globalThis as { awningScan?: Scan };
const scan = (globals.awningScan ??= { to: null, saved: null, overwrite: false, at: 0, running: null });

const isRunning = () => scan.running !== null;

/** Settles when the promise does or after `ms`, whichever is first; the promise itself carries on. */
function within<T>(promise: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(ms, 0))));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * Local stand-in for QuickNode Streams: reads the two contracts' logs since the last block read.
 * @param fresh the caller has just sent a transaction and needs it in the ledger before it answers
 * @param budgetMs the most this call waits, and walks, in total. Near the head one read is all it takes.
 */
export async function pollChain({ fresh = false, budgetMs = VISITOR_BUDGET_MS } = {}) {
  const deadline = Date.now() + budgetMs;
  if (scan.running) {
    await within(scan.running.catch(() => {}), budgetMs);
    // A read that began before the caller's transaction may have missed it.
    if (!fresh) return;
    // Another caller may start the next read first; wait for that one too, as long as the budget lasts.
    while (isRunning() && Date.now() < deadline) await within(scan.running!.catch(() => {}), deadline - Date.now());
    if (isRunning()) return;
  }
  if (!fresh && Date.now() - scan.at < MIN_GAP_MS) return;
  if (Date.now() >= deadline) return;
  const run = readNewLogs(deadline).finally(() => {
    scan.at = Date.now();
    scan.running = null;
  });
  scan.running = run;
  // A caller that has stopped waiting must not turn a failed read into an unhandled rejection.
  run.catch(() => {});
  return within(run, deadline - Date.now());
}

async function readNewLogs(deadline: number) {
  // Uncached: this runs straight after the agent's own transactions, and viem would otherwise answer
  // from a block number a few seconds old and miss them.
  const latest = await publicClient.getBlockNumber({ cacheTime: 0 });
  let from = scan.to !== null ? scan.to + 1n : await startingBlock();
  // A local chain restarts from block zero while this process, or the database, remembers the old one.
  if (from > latest + 1n) {
    from = 0n;
    scan.overwrite = true;
    await remember(0n);
  }

  const start = from;
  let reached: bigint | null = null;
  for (; from <= latest && Date.now() < deadline; from += CHUNK) {
    const to = from + CHUNK - 1n < latest ? from + CHUNK - 1n : latest;
    const logs = await publicClient.getLogs({ address: [mandateAddress, poolAddress], fromBlock: from, toBlock: to });
    const timestamps = new Map<bigint, number>();
    for (const number of new Set(logs.map((l) => l.blockNumber))) {
      timestamps.set(number, Number((await publicClient.getBlock({ blockNumber: number })).timestamp));
    }
    await ingest(logs, timestamps);
    // Remembered as it goes, so a quiet chain isn't read again from the last event every time.
    scan.to = reached = to;
    if (scan.saved === null || trailing(to) - scan.saved >= SAVE_EVERY) await remember(trailing(to));
  }
  // The end of a walk across a gap is kept even when it is less than a step past the last save.
  if (reached !== null && reached - start + 1n >= SAVE_EVERY && (scan.saved === null || trailing(reached) > scan.saved)) await remember(trailing(reached));
}

const trailing = (block: bigint) => (block > SAVE_LAG ? block - SAVE_LAG : 0n);

const scanKey = () => ({ chainId: chain.id, mandate: mandateAddress.toLowerCase() });

/** Where to start with nothing in memory: the later of the saved position and the newest stored event. */
async function startingBlock() {
  const stored = await lastStoredBlock();
  try {
    const db = await getDb();
    const { chainId, mandate } = scanKey();
    const [row] = await db.select({ to: scanState.scannedTo }).from(scanState).where(and(eq(scanState.chainId, chainId), eq(scanState.mandate, mandate)));
    scan.saved = row ? BigInt(row.to) : null;
  } catch (error) {
    console.error("could not read the saved scan position", error);
  }
  return scan.saved !== null && scan.saved > stored ? scan.saved : stored;
}

/**
 * Saves how far the chain has been read, only ever forward: two instances can race, and the later
 * write of a lower number must not win. A failed save costs a longer walk next time, never a failed read.
 */
async function remember(position: bigint) {
  try {
    const db = await getDb();
    const value = Number(position);
    const forward = sql`greatest(${scanState.scannedTo}, excluded.scanned_to)`;
    // Only a local chain's restart moves the position back, and then it must replace the old chain's number.
    await db
      .insert(scanState)
      .values({ ...scanKey(), scannedTo: value })
      .onConflictDoUpdate({ target: [scanState.chainId, scanState.mandate], set: { scannedTo: scan.overwrite ? value : forward, at: sql`now()` } });
    scan.saved = scan.overwrite || scan.saved === null || position > scan.saved ? position : scan.saved;
    scan.overwrite = false;
  } catch (error) {
    console.error("could not save the scan position", error);
  }
}

/** Where to start after a restart: the newest event already stored, or the block the contracts were deployed at. */
async function lastStoredBlock() {
  const db = await getDb();
  const [last] = await db.select({ block: sql<number>`max(${ledger.blockNumber})` }).from(ledger);
  return last?.block != null ? BigInt(last.block) : deployBlock;
}

/**
 * Brings the ledger up to date when no Stream is doing it. A read that fails is logged, not thrown:
 * the events are still on the chain and the next pass picks them up.
 */
export async function catchUp({ fresh = false, budgetMs }: { fresh?: boolean; budgetMs?: number } = {}) {
  if (streamIsFeeding()) return;
  await pollChain({ fresh, budgetMs }).catch((error) => console.error("could not read new events from the chain", error));
}

export async function recentActivity(owner: string, limit = 60) {
  const db = await getDb();
  return db.select().from(ledger).where(sql`${ledger.owner} = ${owner.toLowerCase()}`).orderBy(desc(ledger.blockNumber), desc(ledger.id)).limit(limit);
}
