import { afterEach, describe, expect, it } from "vitest";
import { MemoryIdempotencyStore } from "../src/idempotency.js";
import { readRecords } from "../src/audit.js";
import { caller } from "./attack/setup.js";
import { GROUPS, PEOPLE } from "./helpers.js";
import { sharedWorld, stalling, startNode, until, type World } from "./pg-node.js";

const { alice, carla } = PEOPLE;
let w: World | undefined;
afterEach(async () => { await w?.close(); w = undefined; });

const holder = (owner: string, correlationId: string) => ({ owner, correlationId, leaseMs: 120_000 });

describe("client request id claims carry a lease (memory store)", () => {
  it("denies a second attempt while the lease runs, and a different request under the same id even after it ran out", () => {
    const s = new MemoryIdempotencyStore();
    expect(s.claim("k", "f", 0, holder("a", "req-a")).kind).toBe("new");
    expect(s.claim("k", "f", 119_000, holder("b", "req-b")).kind).toBe("in_progress");
    expect(s.claim("k", "other", 500_000, holder("b", "req-b")).kind).toBe("mismatch");
  });

  it("admits a take-over after the lease ran out, handing over every earlier correlation id; only the holder may release", () => {
    const s = new MemoryIdempotencyStore();
    s.claim("k", "f", 0, holder("a", "req-a"));
    expect(s.claim("k", "f", 121_000, holder("b", "req-b"))).toEqual({ kind: "taken_over", earlierCorrelationIds: ["req-a"] });
    s.release("k", "a");
    expect(s.claim("k", "f", 300_000, holder("c", "req-c"))).toEqual({ kind: "taken_over", earlierCorrelationIds: ["req-a", "req-b"] });
    s.release("k", "c");
    expect(s.claim("k", "f", 300_000, holder("d", "req-d")).kind).toBe("new");
  });
});

describe("an interrupted write under a client request id, across processes", () => {
  const args = { short_description: "Printer on fire", client_request_id: "crid-lease" };

  it("denies a retry while the first attempt's lease runs, then recovers the write it made instead of writing again", async () => {
    w = await sharedWorld();
    const s = stalling(w.mock);
    const a = await startNode(w, { servicenow: s.servicenow });
    const b = await startNode(w);
    s.stall.mode = "after";
    void a.gw.pipeline.call(caller(alice), "req-first", "create_incident", args);
    await until(() => w!.mock.history().length === 1, "the first write");
    const first = w.mock.history()[0]!;

    const early = await b.gw.pipeline.call(caller(alice), "req-early", "create_incident", args);
    expect(early.ok).toBe(false);
    expect(early.meta.rule).toBe("idempotency.in_progress");

    w.clock.advanceSeconds(121);
    const late = await b.gw.pipeline.call(caller(alice), "req-late", "create_incident", args);
    expect(late.ok).toBe(true);
    expect(late.meta).toMatchObject({ number: first.number, recovered: true });
    expect(w.mock.history()).toHaveLength(1);
    const again = await b.gw.pipeline.call(caller(alice), "req-again", "create_incident", args);
    expect(again.meta).toMatchObject({ number: first.number, replayed: true });
    expect(w.mock.history()).toHaveLength(1);
    const recs = await readRecords(b.gw.auditStore);
    expect(recs.filter((r) => r.stage === "result" && r.writeSeq === first.seq && r.correlationId === "req-first" && r.detail === "recovered_after_lost_reply")).toHaveLength(1);
  });

  it("admits running the request again, once, when the first attempt stopped before its write reached ServiceNow", async () => {
    w = await sharedWorld();
    const s = stalling(w.mock);
    const a = await startNode(w, { servicenow: s.servicenow });
    const b = await startNode(w);
    const c = await startNode(w);
    s.stall.mode = "before";
    void a.gw.pipeline.call(caller(alice), "req-first", "create_incident", args);
    await until(async () => (await readRecords(a.gw.auditStore)).some((r) => r.stage === "intent" && r.requestId === "req-first"), "the first attempt's intent");
    w.clock.advanceSeconds(121);
    const outs = await Promise.all([b, c, b, c].map((n, i) => n.gw.pipeline.call(caller(alice), `req-${i}`, "create_incident", args)));
    expect(w.mock.history()).toHaveLength(1);
    expect(w.mock.history()[0]!.correlationId).not.toBe("req-first");
    const ok = outs.filter((o) => o.ok);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    for (const o of ok) expect(o.meta.number).toBe(w.mock.history()[0]!.number);
    for (const o of outs.filter((x) => !x.ok)) expect(o.meta.rule).toBe("idempotency.in_progress");
  });
});

describe("an interrupted apply of an approved proposal, across processes", () => {
  const approverOf = (name: string) => ({ subject: name, groups: GROUPS[name] ?? [] });

  /** Has alice ask for a change on node a, carla approve it, and node a start applying it with the given stall. */
  async function stalledApply(mode: "before" | "after") {
    w = await sharedWorld();
    const s = stalling(w.mock);
    const a = await startNode(w, { servicenow: s.servicenow });
    const b = await startNode(w);
    const ask = await a.gw.pipeline.call(caller(alice), "ask", "resolve_incident", { number: "INC0010002", close_code: "Solved (Permanently)", close_notes: "Fixed." });
    const id = ask.meta.proposal_id as string;
    expect((await a.gw.approval.recordApproval(id, approverOf(carla), "ok")).ok).toBe(true);
    s.stall.mode = mode;
    void a.gw.approval.applyApproved(id, "apply-a");
    await until(async () => (await b.gw.approval.load(id))?.status === "applying", "the apply lease");
    if (mode === "after") await until(() => w!.mock.history().length === 1, "the write");
    return { a, b, id, w };
  }

  it("denies another process while the lease runs, then recovers the landed write by correlation id without writing again", async () => {
    const { b, id } = await stalledApply("after");
    const early = await b.gw.approval.applyApproved(id, "apply-b1");
    expect(early).toMatchObject({ ok: false, code: "in_progress" });
    w!.clock.advanceSeconds(121);
    const late = await b.gw.approval.applyApproved(id, "apply-b2");
    expect(late.ok).toBe(true);
    expect(late.ok && late.proposal.result).toMatchObject({ recovered: true, writeSeq: w!.mock.history()[0]!.seq });
    expect(w!.mock.history()).toHaveLength(1);
  });

  it("admits a single fresh apply after the lease ran out when the stalled attempt never reached ServiceNow", async () => {
    const { b, id } = await stalledApply("before");
    expect(await b.gw.approval.applyApproved(id, "apply-b1")).toMatchObject({ ok: false, code: "in_progress" });
    w!.clock.advanceSeconds(121);
    const late = await b.gw.approval.applyApproved(id, "apply-b2");
    expect(late.ok && late.proposal.result).toMatchObject({ recovered: false });
    expect(w!.mock.history()).toHaveLength(1);
    expect((await b.gw.approval.applyApproved(id, "apply-b3"))).toMatchObject({ ok: true, repeated: true });
    expect(w!.mock.history()).toHaveLength(1);
  });
});
