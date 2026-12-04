import { randomBytes } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inject } from "vitest";
import { DatabaseAddressError, openDatabase, poolSettings } from "../src/store/db.js";
import { freshDatabase, type TestDatabase } from "./pg.js";

// The test server asks roles named aag_pw_* for a password (see global-setup-pg.ts) and trusts every other role.

let test: TestDatabase;
let role: string;
let roleUrl: string;
const secret = `s-${randomBytes(8).toString("hex")}`;

/** Runs one statement as the test server's superuser. */
async function asAdmin(sql: string): Promise<void> {
  const c = new pg.Client({ connectionString: inject("pgAdminUrl") });
  await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}

beforeAll(async () => {
  test = await freshDatabase();
  role = `aag_pw_${randomBytes(5).toString("hex")}`;
  await asAdmin(`CREATE ROLE ${role} LOGIN PASSWORD '${secret}'`);
  const u = new URL(test.url);
  u.username = role;
  roleUrl = u.toString();
});

afterAll(async () => {
  await test.drop();
  await asAdmin(`DROP ROLE IF EXISTS ${role}`);
});

describe("the database password is given separately and reaches the server", () => {
  it("admits a login whose password file holds the right password", async () => {
    const db = await openDatabase({ connectionString: roleUrl, password: secret });
    try {
      const r = await db.pool.query<{ u: string }>("SELECT current_user AS u");
      expect(r.rows[0]?.u).toBe(role);
    } finally { await db.close(); }
  });

  it("refuses a login with a wrong password", async () => {
    await expect(openDatabase({ connectionString: roleUrl, password: "wrong" })).rejects.toThrow(/password authentication failed/);
    // Without any password the client gives up mid handshake and leaves the server a half open session until the
    // server's own authentication timeout, which would hold up dropping the test database; the settings are checked instead.
    expect(poolSettings({ connectionString: roleUrl })).not.toHaveProperty("password");
  });

  it("passes the given password even though the address names the user", () => {
    const s = poolSettings({ connectionString: roleUrl, password: secret });
    expect(s.password).toBe(secret);
    expect(s.user).toBe(role);
    expect(s).not.toHaveProperty("connectionString");
  });

  it("refuses an address that carries a password, even an empty one", () => {
    for (const bad of [
      "postgres://aag:hunter2@db/aag",
      "postgres://aag:@db/aag",
      "postgresql://aag:@/aag?host=/tmp",
    ]) {
      expect(() => poolSettings({ connectionString: bad, password: secret }), bad).toThrow(DatabaseAddressError);
    }
  });

  it("refuses a parameter it does not understand, a non postgres address and an unknown sslmode", () => {
    expect(() => poolSettings({ connectionString: "postgres://aag@db/aag?password=x" })).toThrow(/not supported: password/);
    expect(() => poolSettings({ connectionString: "mysql://aag@db/aag" })).toThrow(DatabaseAddressError);
    expect(() => poolSettings({ connectionString: "postgres://aag@db/aag?sslmode=prefer" })).toThrow(DatabaseAddressError);
  });

  it("verifies the server certificate whenever TLS is asked for", () => {
    expect(poolSettings({ connectionString: "postgres://aag@db/aag?sslmode=require" }).ssl).toEqual({ rejectUnauthorized: true });
    expect(poolSettings({ connectionString: "postgres://aag@db/aag" }).ssl).toBeUndefined();
  });
});

describe("a database that does not answer fails fast", () => {
  let silent: Server;
  let port = 0;
  const held: Socket[] = [];

  beforeAll(async () => {
    // Accepts connections and never says a word, like a server behind a dropped network path.
    silent = createServer((s) => { held.push(s); });
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", () => r()));
    port = (silent.address() as { port: number }).port;
  });

  afterAll(async () => {
    for (const s of held) s.destroy();
    await new Promise<void>((r) => silent.close(() => r()));
  });

  it("gives up connecting within the connect timeout", async () => {
    const started = Date.now();
    await expect(openDatabase({ connectionString: `postgres://aag@127.0.0.1:${port}/aag`, connectTimeoutMs: 300 })).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("cancels a statement that runs past the statement timeout, and runs a quick one", async () => {
    const db = await openDatabase({ connectionString: test.url, statementTimeoutMs: 200 });
    try {
      const started = Date.now();
      await expect(db.pool.query("SELECT pg_sleep(3)")).rejects.toThrow(/statement timeout/);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect((await db.pool.query<{ one: number }>("SELECT 1 AS one")).rows[0]?.one).toBe(1);
    } finally { await db.close(); }
  });

  it("uses the defaults when no timeouts are given", () => {
    const s = poolSettings({ connectionString: "postgres://aag@db/aag" });
    expect(s.connectionTimeoutMillis).toBe(5_000);
    expect(s.statement_timeout).toBe(10_000);
  });
});
