import { randomBytes } from "node:crypto";
import pg from "pg";
import { inject } from "vitest";
import { type Database, migrate, openDatabase } from "../src/store/db.js";

/** An empty database of its own for one test, on the test run's Postgres server. */
export interface TestDatabase {
  /** A postgres:// address for the new database. */
  url: string;
  /** Opens a migrated pool on it; each call is a separate pool, as a separate process would have. */
  open(max?: number): Promise<Database>;
  /** Drops the database, ending any connection still open to it. */
  drop(): Promise<void>;
}

/** Creates a new, empty database for one test on the server the global setup started. */
export async function freshDatabase(): Promise<TestDatabase> {
  const admin = inject("pgAdminUrl");
  const name = `aag_t_${randomBytes(6).toString("hex")}`;
  const client = new pg.Client({ connectionString: admin });
  await client.connect();
  try { await client.query(`CREATE DATABASE ${name}`); } finally { await client.end(); }
  const u = new URL(admin);
  u.pathname = `/${name}`;
  const url = u.toString();
  return {
    url,
    async open(max) {
      const db = await openDatabase({ connectionString: url, ...(max ? { max } : {}) });
      await migrate(db);
      return db;
    },
    async drop() {
      const c = new pg.Client({ connectionString: admin });
      await c.connect();
      try { await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await c.end(); }
    },
  };
}

/** True when the run selected the Postgres stores for the shared harness (the postgres project). */
export function postgresSelected(): boolean {
  return process.env.AAG_STORE === "postgres";
}

/** Creates a login role that is a member of aag_app (the role the migrations grant), and returns its address and a drop. */
export async function appLogin(test: TestDatabase): Promise<{ url: string; drop(): Promise<void> }> {
  const admin = inject("pgAdminUrl");
  const name = `aag_login_${randomBytes(5).toString("hex")}`;
  const c = new pg.Client({ connectionString: admin });
  await c.connect();
  try { await c.query(`CREATE ROLE ${name} LOGIN IN ROLE aag_app`); } finally { await c.end(); }
  const u = new URL(test.url);
  u.username = name;
  return {
    url: u.toString(),
    async drop() {
      const d = new pg.Client({ connectionString: admin });
      await d.connect();
      try { await d.query(`DROP ROLE IF EXISTS ${name}`); } finally { await d.end(); }
    },
  };
}
