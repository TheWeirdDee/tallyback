import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

export type Db = NodePgDatabase<typeof schema>;

export interface DbHandle {
  db: Db;
  pool: pg.Pool;
  close(): Promise<void>;
}

// numeric(78,0) is read as a decimal string; bigint columns are read as bigint where mapped.
pg.types.setTypeParser(1700, (v) => v);

export function createDb(connectionString: string, opts: { max?: number } = {}): DbHandle {
  const pool = new pg.Pool({
    connectionString,
    max: opts.max ?? 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  pool.on("error", () => {
    // Idle client errors are surfaced on the next query; keep the process alive.
  });
  const db = drizzle(pool, { schema });
  return { db, pool, close: () => pool.end() };
}
