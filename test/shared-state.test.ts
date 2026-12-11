import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalJWKSet } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { FileAuditSink, readRecords, verifySink } from "../src/audit.js";
import { ManualClock } from "../src/clock.js";
import { createGateway, type Gateway } from "../src/gateway.js";
import type { LimitConfig } from "../src/limits.js";
import { Logger } from "../src/log.js";
import { MockServiceNow } from "../src/servicenow/mock/instance.js";
import { type Database, migrate } from "../src/store/db.js";
import { sharedStores } from "../src/store/postgres.js";
import { caller } from "./attack/setup.js";
import { ALLOWED_APPS, GROUPS, ISSUER, PEOPLE, RESOURCE, START, testKeys } from "./helpers.js";
import { freshDatabase, type TestDatabase } from "./pg.js";

const { alice, carla, dmitri } = PEOPLE;
const approverOf = (name: string) => ({ subject: name, groups: GROUPS[name] ?? [] });
const LIMITS: LimitConfig = {
  person: { capacity: 10_000, refillPerSecond: 1000 },
  app: { capacity: 10_000, refillPerSecond: 1000 },
  tool: { capacity: 10_000, refillPerSecond: 1000 },
  global: { capacity: 10_000, refillPerSecond: 1000 },
  dailyChangesPerPerson: 1000,
};

/** One gateway process: its own pool, caches and owner id, sharing the database, the audit file and ServiceNow. */
interface Node { gw: Gateway; db: Database; stop(): Promise<void> }

let test: TestDatabase | undefined;
let dir: string | undefined;
const nodes: Node[] = [];

afterEach(async () => {
  for (const n of nodes.splice(0)) await n.stop();
  await test?.drop();
  test = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

/** Sets up the shared parts: a fresh database, an audit file, ServiceNow and a clock. */
async function world(): Promise<{ mock: MockServiceNow; clock: ManualClock; auditPath: string }> {
  test = await freshDatabase();
  dir = mkdtempSync(join(tmpdir(), "aag-shared-"));
  const clock = new ManualClock(START);
  return { mock: new MockServiceNow(clock), clock, auditPath: join(dir, "audit.jsonl") };
}

/** Starts one more gateway on the shared parts, as a separate process would. */
async function node(w: { mock: MockServiceNow; clock: ManualClock; auditPath: string }, limits: Partial<LimitConfig> = {}): Promise<Node> {
  const keys = await testKeys();
  const db = await test!.open(4);
  const gw = createGateway({
    issuer: ISSUER, resource: RESOURCE, allowedAgentApps: ALLOWED_APPS, keys: createLocalJWKSet(keys.jwks),
    auditSink: new FileAuditSink(w.auditPath), servicenow: w.mock, clock: w.clock, logger: new Logger(() => undefined),
    limits: { ...LIMITS, ...limits }, shared: sharedStores(db, w.clock),
  });
  let stopped = false;
  const n: Node = { gw, db, async stop() { if (stopped) return; stopped = true; await gw.shared?.proposals.flush(); await db.close(); } };
  nodes.push(n);
  return n;
}

const resolveArgs = (number: string) => ({ number, close_code: "Solved (Permanently)", close_notes: "Fixed." });

describe("shared Postgres state: migrations", () => {
  it("applies each migration once and records it in the version table", async () => {
    test = await freshDatabase();
    const db = await test.open();
    try {
      expect(await migrate(db)).toEqual([]);
      const rows = (await db.pool.query<{ version: number; name: string }>("SELECT version, name FROM schema_migrations ORDER BY version")).rows;
      expect(rows).toEqual([{ version: 1, name: "001_shared_state.sql" }, { version: 2, name: "002_audit_leases_logins.sql" }, { version: 3, name: "003_pause_switch.sql" }, { version: 4, name: "004_agent_memory.sql" }]);
    } finally {
      await db.close();
    }
  });
});

describe("shared Postgres state: a restart loses nothing", () => {
  it("proposals, the daily cap, client request ids and the audit chain carry over to a new process", async () => {
    const w = await world();
    const a = await node(w, { dailyChangesPerPerson: 3 });
    const created = await a.gw.pipeline.call(caller(alice), "r1", "create_incident", { short_description: "Printer broken", client_request_id: "crid-1" });
    expect(created.ok).toBe(true);
    const ask = await a.gw.pipeline.call(caller(alice), "r2", "resolve_incident", resolveArgs("INC0010002"));
    const id = ask.meta.proposal_id as string;
    expect(id).toBeTruthy();
    await a.stop();

    const b = await node(w, { dailyChangesPerPerson: 3 });
    expect((await b.gw.approval.load(id))?.status).toBe("pending");
    // The same client request id replays the first answer instead of creating a second incident.
    const again = await b.gw.pipeline.call(caller(alice), "r3", "create_incident", { short_description: "Printer broken", client_request_id: "crid-1" });
    expect(again.meta).toMatchObject(created.meta);
    expect(w.mock.history()).toHaveLength(1);
    // The proposal made before the restart can be approved and applied after it, once.
    expect((await b.gw.approval.approve(id, approverOf(carla), "r4")).ok).toBe(true);
    expect(w.mock.history()).toHaveLength(2);
    expect((await b.gw.approval.approve(id, approverOf(dmitri), "r5")).ok).toBe(false);
    // Two of three daily changes were used before and across the restart; the third lands, the fourth is refused.
    expect((await b.gw.pipeline.call(caller(alice), "r6", "create_incident", { short_description: "Third" })).ok).toBe(true);
    const fourth = await b.gw.pipeline.call(caller(alice), "r7", "create_incident", { short_description: "Fourth" });
    expect(fourth.ok).toBe(false);
    expect(w.mock.history()).toHaveLength(3);
    // One unbroken chain across both processes.
    const sink = new FileAuditSink(w.auditPath);
    const chain = await verifySink(sink);
    expect(chain.ok).toBe(true);
    const recs = await readRecords(sink);
    expect(recs.map((r) => r.seq)).toEqual(recs.map((_, i) => i + 1));
  });
});

describe("shared Postgres state: two processes never apply one change twice", () => {
  it("parallel approvals and applies from two gateways on one database write each change exactly once", async () => {
    const w = await world();
    const a = await node(w);
    const b = await node(w);
    const ids: string[] = [];
    const open = w.mock.directView(alice, "incident").filter((r) => r.active === "true" && (GROUPS[alice] ?? []).includes(r.assignment_group!)).map((r) => r.number!);
    expect(open.length).toBeGreaterThanOrEqual(3);
    for (const n of open.slice(0, 4)) {
      ids.push((await a.gw.pipeline.call(caller(alice), `ask-${n}`, "resolve_incident", resolveArgs(n))).meta.proposal_id as string);
    }
    for (const id of ids) {
      // Two approvers at once, one through each process; only one approval is recorded.
      const before = w.mock.history().length;
      const approvals = await Promise.all([a.gw.approval.recordApproval(id, approverOf(carla), "x1"), b.gw.approval.recordApproval(id, approverOf(dmitri), "x2")]);
      expect(approvals.filter((r) => r.ok)).toHaveLength(1);
      expect(w.mock.history()).toHaveLength(before);
      // Then six applies at once, three in each process.
      const retries = await Promise.all([a, b, a, b, a, b].map((n, i) => n.gw.approval.applyApproved(id, `retry-${i}`)));
      for (const r of retries) expect(r.ok || r.code === "in_progress").toBe(true);
      expect((await a.gw.approval.load(id))?.status).toBe("applied");
    }
    const hist = w.mock.history();
    expect(hist).toHaveLength(ids.length);
    expect(new Set(hist.map((e) => e.number)).size).toBe(ids.length);
    const recs = await readRecords(new FileAuditSink(w.auditPath));
    for (const e of hist) expect(recs.filter((r) => r.stage === "result" && r.writeSeq === e.seq)).toHaveLength(1);
    expect((await verifySink(new FileAuditSink(w.auditPath))).ok).toBe(true);
  });

  it("the daily cap holds across two processes asked at the same time", async () => {
    const w = await world();
    const a = await node(w, { dailyChangesPerPerson: 3 });
    const b = await node(w, { dailyChangesPerPerson: 3 });
    const outs = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).gw.pipeline.call(caller(alice), `c${i}`, "create_incident", { short_description: `Ticket ${i}` })));
    expect(outs.filter((o) => o.ok)).toHaveLength(3);
    expect(w.mock.history()).toHaveLength(3);
  });

  it("one client request id sent to two processes at once runs once", async () => {
    const w = await world();
    const a = await node(w);
    const b = await node(w);
    const args = { short_description: "Once only", client_request_id: "same-id" };
    const outs = await Promise.all([a, b, a, b].map((n, i) => n.gw.pipeline.call(caller(alice), `d${i}`, "create_incident", args)));
    expect(w.mock.history()).toHaveLength(1);
    // Every answer is either the first one replayed or a refusal saying the first is still running.
    const ok = outs.filter((o) => o.ok);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    for (const o of ok) expect(o.meta.number).toBe(ok[0]!.meta.number);
    for (const o of outs.filter((x) => !x.ok)) expect(o.meta.rule).toBe("idempotency.in_progress");
  });
});
