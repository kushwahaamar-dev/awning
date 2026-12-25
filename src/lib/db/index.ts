import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { migrate as migratePg } from "drizzle-orm/node-postgres/migrator";
import { drizzle as drizzlePglite, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import * as schema from "./schema";

export type Db = PgliteDatabase<typeof schema>;

const migrationsFolder = path.join(process.cwd(), "drizzle");

// With DATABASE_URL set this talks to a real Postgres; otherwise it runs Postgres in-process
// from ./.data so a fresh clone works with no setup. Both speak the same SQL.
async function connect(): Promise<Db> {
  const url = process.env.DATABASE_URL;
  if (url) {
    const db = drizzlePg(url, { schema, casing: "snake_case" });
    try {
      await migratePg(db, { migrationsFolder });
    } catch (error) {
      await db.$client.end().catch(() => {});
      throw error;
    }
    return db as unknown as Db;
  }
  const client = new PGlite(process.env.AWNING_DATA_DIR ?? ".data/pg");
  const db = drizzlePglite(client, { schema, casing: "snake_case" });
  try {
    await migratePglite(db, { migrationsFolder });
  } catch (error) {
    // A retry must not open the same data directory a second time beside this one.
    await client.close().catch(() => {});
    throw error;
  }
  return db;
}

// Next's dev server reloads modules; keep one connection per process.
const globals = globalThis as { awningDb?: Promise<Db> };

export function getDb(): Promise<Db> {
  // A connection that failed is not kept: two instances migrating at once can make one fail, and it should try again.
  return (globals.awningDb ??= connect().catch((error) => {
    globals.awningDb = undefined;
    throw error;
  }));
}

export * from "./schema";
