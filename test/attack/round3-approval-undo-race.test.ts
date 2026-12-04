import { createLocalJWKSet } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { type AuditSink, MemoryAuditSink, readRecords } from "../../src/audit.js";
import { ManualClock } from "../../src/clock.js";
import { createGateway, type Gateway } from "../../src/gateway.js";
import { Logger } from "../../src/log.js";
import { MockServiceNow } from "../../src/servicenow/mock/instance.js";
import { sharedStores } from "../../src/store/postgres.js";
import { ALLOWED_APPS, ISSUER, RESOURCE, START, testKeys } from "../helpers.js";
import { freshDatabase, type TestDatabase } from "../pg.js";
import { until } from "../pg-node.js";
import { caller } from "./setup.js";
import { round2Rig } from "./round2-setup.js";

const RESOLVE = { number: "INC0010002", close_code: "Solved (Permanently)", close_notes: "Fixed." };
const CARLA = { subject: "carla.mendes", groups: ["team-managers"] };

/**
 * An audit sink that holds the approval record until the test lets it go, and then stores it or fails it. While it
 * is held, the approval is in flight: the decision is made but its audit record is not yet written.
 */
function heldApproval(inner: AuditSink): { sink: AuditSink; held: () => boolean; release: (fail: boolean) => void } {
  let waiting: ((fail: boolean) => void) | undefined;
  const sink: AuditSink = {
    append: async (l: string) => {
      if (l.includes("approval.recorded") && waiting === undefined) {
        const fail = await new Promise<boolean>((r) => { waiting = r; });
        if (fail) throw new Error("disk full");
      }
      await inner.append(l);
    },
    readAll: () => inner.readAll(),
    ...(inner.readLast ? { readLast: () => inner.readLast!() } : {}),
    ...(inner.readAfter ? { readAfter: (s: number) => inner.readAfter!(s) } : {}),
  };
  return { sink, held: () => waiting !== undefined, release: (fail) => waiting!(fail) };
}

/** Gives the racing apply time to read the proposal and act on what it read. */
const settle = () => new Promise((r) => setTimeout(r, 100));

describe("attack round 3: an apply racing an approval whose audit record fails", () => {
  it("cannot apply the change while the approval's audit record is unconfirmed (memory store)", async () => {
    let h: ReturnType<typeof heldApproval> | undefined;
    const r = await round2Rig({ wrapSink: (inner) => (h = heldApproval(inner)).sink });
    const alice = caller("alice.okafor");
    const ask = await r.gw.pipeline.call(alice, "q1", "resolve_incident", RESOLVE);
    const id = ask.meta.proposal_id as string;

    const approving = r.gw.approval.recordApproval(id, CARLA, "a1");
    await until(() => h!.held(), "the approval's audit write");
    // The agent asks again while the approval's audit record is still being written.
    const racing = r.gw.approval.applyApproved(id, "q2");
    await settle();
    h!.release(true);
    const approval = await approving;
    const raced = await racing;

    expect(approval).toMatchObject({ ok: false, code: "audit_unavailable" });
    expect(raced.ok).toBe(false);
    expect(r.mock.history().filter((x) => x.correlationId === id)).toHaveLength(0);
    expect(r.gw.approval.get(id)!.status).toBe("pending");
    const recs = await readRecords(r.sink);
    expect(recs.some((x) => x.ruleId === "approval.recorded")).toBe(false);
    expect(recs.some((x) => x.tool === "approval.apply" && x.stage === "intent")).toBe(false);
  });

  it("applies once the approval's audit record is confirmed, and only then (memory store)", async () => {
    let h: ReturnType<typeof heldApproval> | undefined;
    const r = await round2Rig({ wrapSink: (inner) => (h = heldApproval(inner)).sink });
    const alice = caller("alice.okafor");
    const ask = await r.gw.pipeline.call(alice, "q1", "resolve_incident", RESOLVE);
    const id = ask.meta.proposal_id as string;

    const approving = r.gw.approval.recordApproval(id, CARLA, "a1");
    await until(() => h!.held(), "the approval's audit write");
    const racing = r.gw.approval.applyApproved(id, "q2");
    await settle();
    h!.release(false);
    expect((await approving).ok).toBe(true);
    expect((await racing).ok).toBe(false);
    expect(r.mock.history().filter((x) => x.correlationId === id)).toHaveLength(0);

    const applied = await r.gw.pipeline.call(alice, "q3", "resolve_incident", RESOLVE);
    expect(applied.meta.status).toBe("done");
    expect(r.mock.history().filter((x) => x.correlationId === id)).toHaveLength(1);
    const recs = await readRecords(r.sink);
    const approvedAt = recs.findIndex((x) => x.ruleId === "approval.recorded" && x.proposalId === id);
    const intentAt = recs.findIndex((x) => x.tool === "approval.apply" && x.stage === "intent" && x.proposalId === id);
    expect(approvedAt).toBeGreaterThanOrEqual(0);
    expect(intentAt).toBeGreaterThan(approvedAt);
  });

  describe("with the shared database", () => {
    let test: TestDatabase | undefined;
    const closers: Array<() => Promise<void>> = [];
    afterEach(async () => {
      for (const c of closers.splice(0)) await c();
      await test?.drop();
      test = undefined;
    });

    /** Starts a gateway process on the test database whose audit table writes go through wrap. */
    async function node(clock: ManualClock, mock: MockServiceNow, wrap?: (inner: AuditSink) => AuditSink): Promise<Gateway> {
      const keys = await testKeys();
      const db = await test!.open(4);
      const shared = sharedStores(db, clock);
      const gw = createGateway({
        issuer: ISSUER, resource: RESOURCE, allowedAgentApps: ALLOWED_APPS, keys: createLocalJWKSet(keys.jwks),
        auditSink: new MemoryAuditSink(), servicenow: mock, clock, logger: new Logger(() => undefined),
        shared: wrap ? { ...shared, audit: wrap(shared.audit) as unknown as typeof shared.audit } : shared,
      });
      closers.push(async () => { await shared.proposals.flush().catch(() => undefined); await db.close(); });
      return gw;
    }

    it("an apply at another process during the approval's failed audit write writes nothing", async () => {
      test = await freshDatabase();
      const clock = new ManualClock(START);
      const mock = new MockServiceNow(clock);
      let h: ReturnType<typeof heldApproval> | undefined;
      const page = await node(clock, mock, (inner) => (h = heldApproval(inner)).sink);
      const gw = await node(clock, mock);
      const alice = caller("alice.okafor");
      const ask = await gw.pipeline.call(alice, "q1", "resolve_incident", RESOLVE);
      const id = ask.meta.proposal_id as string;

      const approving = page.approval.recordApproval(id, CARLA, "a1");
      await until(() => h!.held(), "the approval's audit write");
      const racing = gw.approval.applyApproved(id, "q2");
      await settle();
      h!.release(true);
      expect(await approving).toMatchObject({ ok: false, code: "audit_unavailable" });
      expect((await racing).ok).toBe(false);
      expect(mock.history().filter((x) => x.correlationId === id)).toHaveLength(0);
      expect((await gw.approval.load(id))!.status).toBe("pending");
      const recs = await readRecords(gw.auditStore);
      expect(recs.some((x) => x.ruleId === "approval.recorded")).toBe(false);
      expect(recs.some((x) => x.tool === "approval.apply" && x.stage === "intent")).toBe(false);

      // Approved again with the audit log working, the change applies once.
      expect((await gw.approval.recordApproval(id, CARLA, "a3")).ok).toBe(true);
      expect((await gw.pipeline.call(alice, "q3", "resolve_incident", RESOLVE)).meta.status).toBe("done");
      expect(mock.history().filter((x) => x.correlationId === id)).toHaveLength(1);
    });
  });
});
