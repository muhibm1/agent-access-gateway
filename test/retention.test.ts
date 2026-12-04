import { afterEach, describe, expect, it } from "vitest";
import { PgAuditSink } from "../src/store/postgres.js";
import { LOCKS } from "../src/store/db.js";
import { DEFAULT_RETENTION, runRetention } from "../src/store/retention.js";
import { caller } from "./attack/setup.js";
import { GROUPS, PEOPLE } from "./helpers.js";
import { type Node, sharedWorld, startNode, type World } from "./pg-node.js";

const { alice, carla } = PEOPLE;
const DAY = 86_400;
let w: World | undefined;
afterEach(async () => { await w?.close(); w = undefined; });

/** Counts the rows of a table. */
async function rows(n: Node, table: string): Promise<number> {
  return Number((await n.db.pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]!.n);
}

describe("the retention job", () => {
  it("admits: removes finished proposals, used client request ids, idle sessions and old counters after their windows, and never an audit row", async () => {
    w = await sharedWorld();
    const n = await startNode(w);
    const p = n.gw.pipeline;
    expect((await p.call(caller(alice), "c1", "create_incident", { short_description: "Old", client_request_id: "old-1" })).ok).toBe(true);
    const ask = await p.call(caller(alice), "a1", "resolve_incident", { number: "INC0010002", close_code: "Solved (Permanently)", close_notes: "Fixed." });
    await n.gw.approval.approve(ask.meta.proposal_id as string, { subject: carla, groups: GROUPS[carla]! }, "ap");
    await n.db.pool.query("INSERT INTO approver_sessions (hash, subject, groups, auth_time, created_at, last_seen_at, csrf, groups_checked_at) VALUES ('h-old', 'x', '[]', 0, $1, $1, 'c', $1)", [w.clock.now()]);
    await n.db.pool.query("INSERT INTO signin_failures (source, window_start, failures, suppressed) VALUES ('mcp:x', $1, 3, 0)", [w.clock.now()]);
    const auditBefore = await rows(n, "audit_log");
    expect(auditBefore).toBeGreaterThan(0);

    // Within every window nothing goes.
    w.clock.advanceSeconds(DAY / 2);
    expect(await runRetention(n.db, w.clock)).toMatchObject({ proposals: 0, idempotency_keys: 0, approver_sessions: 0, limit_buckets: 0, signin_failures: 0 });

    // A day and more later, a new session and a new claim arrive; then everything older than its window goes.
    w.clock.advanceSeconds(31 * DAY);
    await n.db.pool.query("INSERT INTO approver_sessions (hash, subject, groups, auth_time, created_at, last_seen_at, csrf, groups_checked_at) VALUES ('h-new', 'x', '[]', 0, $1, $1, 'c', $1)", [w.clock.now()]);
    expect((await p.call(caller(alice), "c2", "create_incident", { short_description: "New", client_request_id: "new-1" })).ok).toBe(true);
    const r = await runRetention(n.db, w.clock);
    expect(r).toMatchObject({ proposals: 1, idempotency_keys: 1, approver_sessions: 1, signin_failures: 1 });
    expect(r!.limit_buckets).toBeGreaterThan(0);
    expect(r!.limit_daily).toBeGreaterThan(0);
    expect(await rows(n, "approver_sessions")).toBe(1);
    expect(await rows(n, "idempotency_keys")).toBe(1);
    expect(await rows(n, "audit_log")).toBeGreaterThan(auditBefore);
    expect((await new PgAuditSink(n.db).readAll()).length).toBe(await rows(n, "audit_log"));
  });

  it("denies removal of a claim still held by an attempt and of a proposal being applied under a live lease", async () => {
    w = await sharedWorld();
    const n = await startNode(w);
    const now = w.clock.now();
    await n.db.pool.query("INSERT INTO idempotency_keys (key, fingerprint, state, created_at, lease_owner, lease_until, correlations) VALUES ('k', 'f', 'claimed', $1, 'o', $2, '[\"c\"]')", [now - 400 * DAY * 1000, now - 300 * DAY * 1000]);
    await n.db.pool.query("INSERT INTO proposals (id, status, requester, expires_at, created_at, lease_owner, lease_until, data) VALUES ('prp_000000000001', 'applying', 'a', $1, $1, 'o', $2, '{}')", [now - 400 * DAY * 1000, now + 60_000]);
    const r = await runRetention(n.db, w.clock, { ...DEFAULT_RETENTION, idempotencySeconds: DAY, proposalsSeconds: DAY });
    expect(r).toMatchObject({ idempotency_keys: 0, proposals: 0 });
    expect(await rows(n, "idempotency_keys")).toBe(1);
    expect(await rows(n, "proposals")).toBe(1);
  });

  it("denies a second run while another process holds the retention lock", async () => {
    w = await sharedWorld();
    const n = await startNode(w);
    const other = await n.db.pool.connect();
    try {
      await other.query("SELECT pg_advisory_lock($1)", [LOCKS.retention]);
      expect(await runRetention(n.db, w.clock)).toBeUndefined();
      await other.query("SELECT pg_advisory_unlock($1)", [LOCKS.retention]);
      expect(await runRetention(n.db, w.clock)).toBeDefined();
    } finally {
      other.release();
    }
  });
});
