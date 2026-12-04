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
  /** How long to wait for a connection to the server, in milliseconds. Defaults to 5000. */
  connectTimeoutMs?: number;
  /** How long one statement (including a wait for a lock) may run before the server cancels it, in milliseconds. Defaults to 10000. */
  statementTimeoutMs?: number;
}

/** Fixed advisory lock ids (first key) for the things that must run one at a time across processes. */
export const LOCKS = { migrations: 7_310_001, auditWriter: 7_310_002, retention: 7_310_003, pendingLogins: 7_310_004 } as const;

/** Query parameters a connection address may carry; anything else is refused rather than silently dropped. */
const ADDRESS_PARAMS = new Set(["host", "port", "sslmode", "sslrootcert", "application_name"]);

/** Thrown when a connection address cannot be used as given. */
export class DatabaseAddressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseAddressError";
  }
}

/**
 * Turns a postgres:// address and a separately read password into explicit pool settings. The address is split into
 * host, port, user and database, so the password is always the one given here: an address carrying a password of its
 * own (even an empty one) is refused, as is any parameter this function does not understand.
 */
export function poolSettings(o: DatabaseOptions): pg.PoolConfig {
  let u: URL;
  try { u = new URL(o.connectionString); } catch { throw new DatabaseAddressError("The database address is not a valid address."); }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") throw new DatabaseAddressError("The database address must be a postgres:// address.");
  if (u.password || /^[a-z]+:\/\/[^/@]*:[^/@]*@/i.test(o.connectionString)) throw new DatabaseAddressError("The database address must not carry a password; give it as a file instead.");
  for (const k of u.searchParams.keys()) if (!ADDRESS_PARAMS.has(k)) throw new DatabaseAddressError(`The database address has a parameter that is not supported: ${k}.`);
  const q = u.searchParams;
  const host = q.get("host") ?? (u.hostname ? decodeURIComponent(u.hostname.replace(/^\[|\]$/g, "")) : undefined);
  const port = Number(q.get("port") ?? (u.port || "5432"));
  const sslmode = q.get("sslmode") ?? "disable";
  if (!["disable", "require", "verify-ca", "verify-full"].includes(sslmode)) throw new DatabaseAddressError("The database address has an sslmode that is not supported.");
  const rootcert = q.get("sslrootcert");
  const statementTimeout = o.statementTimeoutMs ?? 10_000;
  return {
    ...(host ? { host } : {}),
    port,
    ...(u.username ? { user: decodeURIComponent(u.username) } : {}),
    ...(u.pathname.length > 1 ? { database: decodeURIComponent(u.pathname.slice(1)) } : {}),
    ...(o.password !== undefined ? { password: o.password } : {}),
    ...(q.get("application_name") ? { application_name: q.get("application_name")! } : {}),
    // Every mode that asks for TLS verifies the server's certificate and name; there is no unverified TLS.
    ...(sslmode === "disable" ? {} : { ssl: { rejectUnauthorized: true, ...(rootcert ? { ca: readFileSync(rootcert, "utf8") } : {}) } }),
    max: o.max ?? 10,
    connectionTimeoutMillis: o.connectTimeoutMs ?? 5_000,
    statement_timeout: statementTimeout,
    // The client gives up a little after the server should have, in case the server cannot answer at all.
    query_timeout: statementTimeout + 2_000,
    idle_in_transaction_session_timeout: statementTimeout * 3,
  };
}

/** Opens a pool to the shared database and checks it answers, within the connect timeout. */
export async function openDatabase(o: DatabaseOptions): Promise<Database> {
  const pool = new pg.Pool(poolSettings(o));
  // An idle client that loses its connection must not crash the process; the next query reconnects.
  pool.on("error", () => undefined);
  try {
    const c = await pool.connect();
    c.release();
  } catch (e) {
    await pool.end().catch(() => undefined);
    throw e;
  }
  return { pool, close: () => pool.end() };
}

/** Says whether the database answers a trivial query now. */
export async function databaseAnswers(db: Database): Promise<boolean> {
  try { await db.pool.query("SELECT 1"); return true; } catch { return false; }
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
