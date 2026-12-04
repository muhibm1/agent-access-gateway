import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

/** One connection pool to the shared database, used by every Postgres store in a process. */
export interface Database {
  pool: pg.Pool;
  /** Closes the pool. */
  close(): Promise<void>;
}

export interface DatabaseOptions {
  /** A postgres:// address without a password in it. */
  connectionString: string;
  /** Read from a file by the caller, never from the environment. */
  password?: string;
  /** Most connections the pool opens. Defaults to 10. */
  max?: number;
}

/** Fixed advisory lock ids (first key) for the things that must run one at a time across processes. */
export const LOCKS = { migrations: 7_310_001, auditWriter: 7_310_002, retention: 7_310_003 } as const;

/** Opens a pool to the shared database and checks it answers. */
export async function openDatabase(o: DatabaseOptions): Promise<Database> {
  const pool = new pg.Pool({ connectionString: o.connectionString, max: o.max ?? 10, ...(o.password !== undefined ? { password: o.password } : {}) });
  // An idle client that loses its connection must not crash the process; the next query reconnects.
  pool.on("error", () => undefined);
  const c = await pool.connect();
  c.release();
  return { pool, close: () => pool.end() };
}

/** The folder of plain SQL migrations shipped with the gateway. */
export function defaultMigrationsDir(): string {
  return fileURLToPath(new URL("../../migrations/", import.meta.url));
}

/**
 * Applies every migration file (NNN_name.sql) not yet recorded in schema_migrations, in order, each in its own
 * transaction. A session advisory lock makes processes that start together apply them once. Returns the versions applied now.
 */
export async function migrate(db: Database, dir = defaultMigrationsDir()): Promise<number[]> {
  const files = readdirSync(dir).filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort();
  const c = await db.pool.connect();
  const applied: number[] = [];
  try {
    await c.query("SELECT pg_advisory_lock($1)", [LOCKS.migrations]);
    try {
      // Checked first, so a login without the right to create tables can start once every migration is applied.
      const exists = (await c.query<{ t: string | null }>("SELECT to_regclass('schema_migrations')::text AS t")).rows[0]?.t;
      if (!exists) await c.query("CREATE TABLE schema_migrations (version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
      const done = new Set((await c.query<{ version: number }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version));
      for (const f of files) {
        const version = Number(f.slice(0, 3));
        if (done.has(version)) continue;
        await c.query("BEGIN");
        try {
          await c.query(readFileSync(join(dir, f), "utf8"));
          await c.query("INSERT INTO schema_migrations (version, name) VALUES ($1, $2)", [version, f]);
          await c.query("COMMIT");
        } catch (e) {
          await c.query("ROLLBACK");
          throw e;
        }
        applied.push(version);
      }
    } finally {
      await c.query("SELECT pg_advisory_unlock($1)", [LOCKS.migrations]);
    }
  } finally {
    c.release();
  }
  return applied;
}

/** Runs a function in one transaction on one client, committing on success and rolling back on any error. */
export async function withTransaction<T>(db: Database, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.pool.connect();
  try {
    await c.query("BEGIN");
    try {
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    }
  } finally {
    c.release();
  }
}
