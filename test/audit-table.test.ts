import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { type AuditSink, FileAuditSink, readRecords, verifySink } from "../src/audit.js";
import { loadConfig } from "../src/config.js";
import { reconcile } from "../src/reconcile.js";
import { openDatabase } from "../src/store/db.js";
import { PgAuditSink } from "../src/store/postgres.js";
import { caller } from "./attack/setup.js";
import { PEOPLE } from "./helpers.js";
import { appLogin } from "./pg.js";
import { sharedWorld, startNode, type World } from "./pg-node.js";

const { alice } = PEOPLE;
let w: World | undefined;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  await w?.close();
  w = undefined;
  for (const f of cleanup.splice(0).reverse()) await f();
});

/** Lines of the exported JSONL file. */
function exported(world: World): string[] {
  try { return readFileSync(world.auditPath, "utf8").split("\n").filter(Boolean); } catch { return []; }
}

describe("the audit table is the system of record", () => {
  it("admits: two processes appending at once make one unbroken chain in the table, and the file export is an exact copy", async () => {
    w = await sharedWorld();
    const a = await startNode(w);
    const b = await startNode(w);
    await Promise.all(Array.from({ length: 60 }, (_, i) => (i % 2 ? a : b).gw.audit.record({ stage: "decision", requestId: `r${i}`, verdict: "deny", ruleId: "test.concurrent" })));
    const table = new PgAuditSink(a.db);
    const lines = await table.readAll();
    expect(lines).toHaveLength(60);
    expect((await readRecords(table)).map((r) => r.seq)).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    expect((await verifySink(table)).ok).toBe(true);
    expect(exported(w)).toEqual(lines);
  });

  it("admits: when the export fails for a while, the table keeps every record and the export catches up afterwards", async () => {
    w = await sharedWorld();
    const file = new FileAuditSink(w.auditPath);
    const broken = { on: false };
    const flaky: AuditSink = { append: async (l) => { if (broken.on) throw new Error("log shipper down"); await file.append(l); }, readAll: () => file.readAll(), readLast: () => file.readLast() };
    const a = await startNode(w, { exportSink: flaky });
    await a.gw.audit.record({ stage: "decision", requestId: "r1", verdict: "deny", ruleId: "test.one" });
    broken.on = true;
    await a.gw.audit.record({ stage: "decision", requestId: "r2", verdict: "deny", ruleId: "test.two" });
    await a.gw.audit.record({ stage: "decision", requestId: "r3", verdict: "deny", ruleId: "test.three" });
    expect(exported(w)).toHaveLength(1);
    expect(a.logs.filter((l) => l.includes("audit_export_failed"))).toHaveLength(2);
    broken.on = false;
    await a.gw.audit.record({ stage: "decision", requestId: "r4", verdict: "deny", ruleId: "test.four" });
    expect(exported(w)).toEqual(await new PgAuditSink(a.db).readAll());
    expect((await verifySink(new FileAuditSink(w.auditPath))).ok).toBe(true);
  });

  it("denies: UPDATE, DELETE and TRUNCATE on the audit table are refused even for the database owner", async () => {
    w = await sharedWorld();
    const a = await startNode(w);
    await a.gw.audit.record({ stage: "decision", requestId: "r1", verdict: "deny", ruleId: "test.one" });
    const owner = await w.test.open(1);
    cleanup.push(() => owner.close());
    await expect(owner.pool.query("UPDATE audit_log SET line = 'x'")).rejects.toThrow(/append-only/);
    await expect(owner.pool.query("DELETE FROM audit_log")).rejects.toThrow(/append-only/);
    await expect(owner.pool.query("TRUNCATE audit_log")).rejects.toThrow(/append-only/);
    expect(await new PgAuditSink(owner).readAll()).toHaveLength(1);
  });

  it("denies the application role any UPDATE or DELETE on the audit table, and admits it to run the whole gateway", async () => {
    w = await sharedWorld();
    // Migrate as the owner first; then a login that holds only aag_app runs a gateway node.
    const owner = await w.test.open(1);
    await owner.close();
    const login = await appLogin(w.test);
    cleanup.push(() => login.drop());
    const n = await startNode(w, { url: login.url });
    const out = await n.gw.pipeline.call(caller(alice), "req-app-role", "create_incident", { short_description: "Written by the app role" });
    expect(out.ok).toBe(true);
    expect((await verifySink(n.gw.auditStore)).ok).toBe(true);
    const app = await openDatabase({ connectionString: login.url, max: 1 });
    cleanup.push(() => app.close());
    await expect(app.pool.query("UPDATE audit_log SET line = 'x' WHERE seq = 1")).rejects.toThrow(/permission denied/);
    await expect(app.pool.query("DELETE FROM audit_log WHERE seq = 1")).rejects.toThrow(/permission denied/);
    await expect(app.pool.query("TRUNCATE audit_log")).rejects.toThrow(/permission denied/);
    // The migrations stay with the owner: the app role cannot create tables.
    await expect(app.pool.query("CREATE TABLE sneaky (x int)")).rejects.toThrow(/permission denied/);
  });

  it("denies: a row slipped into the table by someone without the key breaks the chain", async () => {
    w = await sharedWorld();
    const a = await startNode(w);
    await a.gw.audit.record({ stage: "decision", requestId: "r1", verdict: "deny", ruleId: "test.one" });
    const forged = JSON.stringify({ v: 1, seq: 2, time: "2026-12-01T10:00:00.000Z", stage: "result", requestId: "x", prev: "0".repeat(64), mac: "0".repeat(64) });
    await a.db.pool.query("INSERT INTO audit_log (seq, line) VALUES (2, $1)", [forged]);
    const chain = await verifySink(new PgAuditSink(a.db));
    expect(chain).toMatchObject({ ok: false, line: 2 });
    // The next real record cannot take the forged row's place.
    await expect(a.gw.audit.record({ stage: "decision", requestId: "r3", verdict: "deny", ruleId: "test.three" })).resolves.toMatchObject({ seq: 3 });
    expect((await verifySink(new PgAuditSink(a.db))).ok).toBe(false);
  });
});

describe("reconciliation reads the audit table", () => {
  it("admits: every downstream write made through two processes has its result record in the table", async () => {
    w = await sharedWorld();
    const a = await startNode(w);
    const b = await startNode(w);
    for (let i = 0; i < 6; i++) expect((await (i % 2 ? a : b).gw.pipeline.call(caller(alice), `c${i}`, "create_incident", { short_description: `Ticket ${i}` })).ok).toBe(true);
    const r = await reconcile(a.gw.auditStore, w.mock.history());
    expect(r).toMatchObject({ ok: true, unaudited: [], missingDownstream: [] });
    expect(r.chain.ok).toBe(true);
  });

  it("denies: a write made around the gateway, and an audited write missing downstream, are both reported", async () => {
    w = await sharedWorld();
    const a = await startNode(w);
    expect((await a.gw.pipeline.call(caller(alice), "c1", "create_incident", { short_description: "Through the gateway" })).ok).toBe(true);
    const around = await w.mock.create(await w.mock.forSubject(alice), "incident", { short_description: "Around the gateway" });
    const r = await reconcile(a.gw.auditStore, w.mock.history());
    expect(r.ok).toBe(false);
    expect(r.unaudited.map((x) => x.seq)).toEqual([around.historySeq]);
    const r2 = await reconcile(a.gw.auditStore, []);
    expect(r2.missingDownstream).toHaveLength(1);
  });
});

describe("the audit export setting", () => {
  it("denies stdout as the export without a database, where the file is the only record", () => {
    const base = { GATEWAY_ISSUER: "https://login.example.test/", GATEWAY_RESOURCE: "r", GATEWAY_JWKS_URL: "https://login.example.test/jwks", GATEWAY_ALLOWED_APPS: "a" };
    expect(() => loadConfig({ ...base, GATEWAY_AUDIT_EXPORT: "stdout" })).toThrow(/GATEWAY_AUDIT_EXPORT=stdout needs GATEWAY_DATABASE_URL/);
    expect(() => loadConfig({ ...base, GATEWAY_AUDIT_EXPORT: "syslog" })).toThrow(/GATEWAY_AUDIT_EXPORT must be file or stdout/);
  });
});
