import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDb } from "./index";

const migration = vi.hoisted(() => ({ fail: false }));
vi.mock("drizzle-orm/pglite/migrator", async (importOriginal) => {
  const actual = await importOriginal<typeof import("drizzle-orm/pglite/migrator")>();
  return { ...actual, migrate: (...args: Parameters<typeof actual.migrate>) => (migration.fail ? Promise.reject(new Error("migration lost a race")) : actual.migrate(...args)) };
});

const globals = globalThis as { awningDb?: Promise<unknown> };
const full = path.join(process.cwd(), "drizzle");

afterEach(() => {
  migration.fail = false;
  globals.awningDb = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("getDb", () => {
  it("tries again after a connection that failed, instead of keeping the failure", async () => {
    // Nothing listens on port 1, so connecting and migrating fails the way a lost race would.
    vi.stubEnv("DATABASE_URL", "postgres://nobody@127.0.0.1:1/none");
    globals.awningDb = undefined;
    await expect(getDb()).rejects.toThrow();
    expect(globals.awningDb).toBeUndefined();

    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("AWNING_DATA_DIR", "memory://retry");
    const db = await getDb();
    expect(await db.execute("select 1 as one")).toBeTruthy();
    expect(await getDb()).toBe(db);
  });

  it("closes what a failed connection opened, and a failing close does not hide the first error", async () => {
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("AWNING_DATA_DIR", "memory://closed");
    const close = vi.spyOn(PGlite.prototype, "close").mockRejectedValue(new Error("already closed"));
    migration.fail = true;
    await expect(getDb()).rejects.toThrow("migration lost a race");
    expect(close).toHaveBeenCalledTimes(1);
    expect(globals.awningDb).toBeUndefined();
  });

  it("keeps one connection while it works", async () => {
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("AWNING_DATA_DIR", "memory://once");
    expect(await getDb()).toBe(await getDb());
  });
});

describe("the scan_state migration", () => {
  const tables = async (db: PGlite) => (await db.query<{ table_name: string }>("select table_name from information_schema.tables where table_schema = 'public'")).rows.map((r) => r.table_name);

  it("applies to an empty database", async () => {
    const client = new PGlite("memory://empty");
    await migrate(drizzle(client), { migrationsFolder: full });
    expect(await tables(client)).toContain("scan_state");
    expect((await client.query("select * from scan_state")).rows).toEqual([]);
  });

  it("applies to a database already at 0004 with rows in it, and leaves them unchanged", async () => {
    // A copy of the folder as it was before this change.
    const before = mkdtempSync(path.join(os.tmpdir(), "awning-0004-"));
    try {
      cpSync(full, before, { recursive: true });
      const journalPath = path.join(before, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalPath, "utf8"));
      journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 4);
      writeFileSync(journalPath, JSON.stringify(journal));

      const client = new PGlite("memory://at-0004");
      await migrate(drizzle(client), { migrationsFolder: before });
      expect(await tables(client)).not.toContain("scan_state");
      await client.query(`insert into ledger (id, owner, kind, args, block_number, tx_hash, at) values ('0x1:0', '0xabc', 'Rejected', '{"refunded": 1}', 73697971, '0x1', now())`);
      await client.query(`insert into listings (query, markets, at) values ('rain', '[]', now())`);
      const snapshot = async () => ({
        ledger: (await client.query("select * from ledger")).rows,
        listings: (await client.query("select * from listings")).rows,
      });
      const kept = await snapshot();

      await migrate(drizzle(client), { migrationsFolder: full });
      expect(await tables(client)).toContain("scan_state");
      expect(await snapshot()).toEqual(kept);
      expect(kept.ledger).toHaveLength(1);

      // Two instances racing: the loser's statement must not fail.
      const sql = readFileSync(path.join(full, "0005_remember_scan_position.sql"), "utf8");
      await expect(client.exec(sql)).resolves.toBeDefined();
    } finally {
      rmSync(before, { recursive: true, force: true });
    }
  });
});
