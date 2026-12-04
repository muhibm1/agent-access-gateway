import { afterEach, describe, expect, it } from "vitest";
import { PEOPLE, startHarness, type Harness } from "./helpers.js";

const { alice, ben, carla, dmitri, tomas } = PEOPLE;
let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

const approver = (name: string) => ({ subject: name, groups: name === carla ? ["service-desk-alpha", "hr-case-team", "team-managers"] : name === dmitri ? ["change-advisory", "security-operations", "change-managers"] : name === ben ? ["service-desk-bravo"] : [] });

async function askToResolve(x: Harness, number = "INC0010002"): Promise<string> {
  const r = await x.call(alice, "resolve_incident", { number, close_code: "Solved (Permanently)", close_notes: "Reinstalled the profile." });
  expect(r.isError).toBe(false);
  expect(r.meta).toMatchObject({ verdict: "ask", status: "pending_approval" });
  return r.meta.proposal_id as string;
}

describe("an ask verdict becomes a pending proposal", () => {
  it("changes nothing, and tells the agent a person must approve", async () => {
    h = await startHarness();
    const id = await askToResolve(h);
    expect(h.mock.history()).toHaveLength(0);
    expect(h.mock.rawRecord("incident", "INC0010002")!.state).toBe("1");
    const p = h.gateway.approval.get(id)!;
    expect(p).toMatchObject({ status: "pending", requester: alice, table: "incident", action: "resolve", ruleId: "R08-resolve-needs-approval" });
    expect(p.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(p.recordVersion).toBe("0");
  });

  it("is recorded in the audit log as intent then result, both verdict ask, with the proposal id", async () => {
    h = await startHarness();
    const id = await askToResolve(h);
    const recs = (await h.records()).filter((r) => r.tool === "resolve_incident");
    expect(recs.map((r) => [r.stage, r.verdict])).toEqual([["intent", "ask"], ["result", "ask"]]);
    expect(recs[1]).toMatchObject({ proposalId: id, ruleId: "R08-resolve-needs-approval", detail: "proposal.created" });
  });

  it("returns the same proposal when the same pending request is repeated", async () => {
    h = await startHarness();
    const a = await askToResolve(h);
    const b = await askToResolve(h);
    expect(b).toBe(a);
    expect(h.gateway.approval.get(a)).toBeDefined();
  });

  it("reassigning, and raising priority to critical in any spelling, also ask; mixing fields with them is denied", async () => {
    h = await startHarness();
    const re = await h.call(alice, "update_incident", { number: "INC0010002", fields: { assigned_to: carla } });
    expect(re.meta).toMatchObject({ verdict: "ask", rule: "R09-reassign-needs-approval" });
    for (const v of ["1", "Critical", "P1", "1 - Critical"]) {
      const r = await h.call(alice, "update_incident", { number: "INC0010002", fields: { priority: v } });
      expect(r.meta, v).toMatchObject({ verdict: "ask", rule: "R10-raise-priority-critical-needs-approval" });
    }
    const mixed = await h.call(alice, "update_incident", { number: "INC0010002", fields: { assigned_to: carla, short_description: "x" } });
    expect(mixed.meta).toMatchObject({ verdict: "deny" });
    expect(h.mock.history()).toHaveLength(0);
  });
});

describe("approval rules", () => {
  it("applies once when a different person in an approver group approves, acting as the requester", async () => {
    h = await startHarness();
    const id = await askToResolve(h);
    const r = await h.gateway.approval.approve(id, approver(carla), "req-1");
    expect(r.ok).toBe(true);
    expect(h.mock.rawRecord("incident", "INC0010002")).toMatchObject({ state: "6", close_code: "Solved (Permanently)" });
    const hist = h.mock.history();
    expect(hist).toHaveLength(1);
    expect(hist[0]).toMatchObject({ actor: alice, correlationId: id });
    const recs = await h.records();
    const done = recs.find((x) => x.stage === "result" && x.tool === "approval.apply")!;
    expect(done).toMatchObject({ approver: carla, proposalId: id, writeSeq: hist[0]!.seq, downstreamStatus: 200, verdict: "ask" });
    expect(recs.find((x) => x.stage === "approval")).toMatchObject({ approver: carla, verdict: "allow", ruleId: "approval.recorded" });
  });

  it("refuses self-approval, in any letter case, and records the refusal", async () => {
    h = await startHarness();
    const id = await askToResolve(h);
    for (const name of [alice, alice.toUpperCase()]) {
      const r = await h.gateway.approval.approve(id, { subject: name, groups: ["team-managers"] }, "r");
      expect(r).toMatchObject({ ok: false, code: "self_approval" });
    }
    expect(h.gateway.approval.get(id)!.status).toBe("pending");
    expect(h.mock.history()).toHaveLength(0);
    expect((await h.records()).some((x) => x.ruleId === "approval.self_approval")).toBe(true);
  });

  it("refuses a different person who holds no approver group", async () => {
    h = await startHarness();
    const id = await askToResolve(h);
    expect(await h.gateway.approval.approve(id, approver(ben), "r")).toMatchObject({ ok: false, code: "not_an_approver" });
    expect(await h.gateway.approval.approve(id, approver(tomas), "r")).toMatchObject({ ok: false, code: "not_an_approver" });
    expect(h.mock.history()).toHaveLength(0);
  });

  it("refuses an unknown proposal, and one that is already rejected", async () => {
    h = await startHarness();
    expect(await h.gateway.approval.approve("prp_nope", approver(carla), "r")).toMatchObject({ ok: false, code: "not_found" });
    const id = await askToResolve(h);
    expect((await h.gateway.approval.reject(id, approver(carla), "r")).ok).toBe(true);
    expect(await h.gateway.approval.approve(id, approver(dmitri), "r")).toMatchObject({ ok: false, code: "not_pending" });
    expect(h.mock.history()).toHaveLength(0);
  });

  it("voids the approval when one character of the stored payload changes after approval", async () => {
    h = await startHarness();
    const id = await askToResolve(h);
    expect((await h.gateway.approval.recordApproval(id, approver(carla), "r")).ok).toBe(true);
    const store = h.gateway.proposals;
    const p = store.get(id)!;
    p.payload.close_notes = "Reinstalled the profile!";
    store.put(p);
    expect(await h.gateway.approval.applyApproved(id, "r")).toMatchObject({ ok: false, code: "payload_changed" });
    expect(h.gateway.approval.get(id)!.status).toBe("void");
    expect(h.mock.history()).toHaveLength(0);
  });

  it("voids the approval when the record changed after the request was made", async () => {
    h = await startHarness();
    const id = await askToResolve(h);
    await h.call(alice, "add_work_note", { number: "INC0010002", note: "More detail from the caller." });
    expect(await h.gateway.approval.approve(id, approver(carla), "r")).toMatchObject({ ok: false, code: "record_changed" });
    expect(h.mock.rawRecord("incident", "INC0010002")!.state).toBe("1");
    expect(h.mock.history()).toHaveLength(1);
  });

  it("voids the approval when the record changes behind the gateway's back", async () => {
    h = await startHarness();
    const id = await askToResolve(h);
    h.mock.rawModify("incident", "INC0010002", { short_description: "Changed elsewhere" });
    expect(await h.gateway.approval.approve(id, approver(carla), "r")).toMatchObject({ ok: false, code: "record_changed" });
  });

  it("voids the approval after the expiry, and refuses to approve an expired proposal", async () => {
    h = await startHarness({ proposalTtlSeconds: 600 });
    const a = await askToResolve(h);
    h.clock.advanceSeconds(601);
    expect(await h.gateway.approval.approve(a, approver(carla), "r")).toMatchObject({ ok: false, code: "expired" });
    const b = await askToResolve(h, "INC0010002");
    expect((await h.gateway.approval.recordApproval(b, approver(carla), "r")).ok).toBe(true);
    h.clock.advanceSeconds(601);
    expect(await h.gateway.approval.applyApproved(b, "r")).toMatchObject({ ok: false, code: "expired" });
    expect(h.mock.history()).toHaveLength(0);
  });

  it("will not apply a proposal that was never approved", async () => {
    h = await startHarness();
    const id = await askToResolve(h);
    expect(await h.gateway.approval.applyApproved(id, "r")).toMatchObject({ ok: false, code: "not_approved" });
    expect(h.mock.history()).toHaveLength(0);
  });

  it("a change ServiceNow would never let the requester make is refused at once and never queued", async () => {
    h = await startHarness();
    // ben is not in the alpha assignment group, so ServiceNow refuses the change before any approver is asked.
    const r = await h.call(ben, "resolve_incident", { number: "INC0010002", close_code: "x", close_notes: "y" });
    expect(r.isError).toBe(true);
    expect(r.meta).toMatchObject({ status: "refused_by_servicenow", downstream_status: 403 });
    expect(r.meta.proposal_id).toBeUndefined();
    expect(h.gateway.approval.list()).toHaveLength(0);
    expect(h.mock.history()).toHaveLength(0);
  });

  it("the approval does not give the requester more than they could do themselves: ServiceNow still refuses", async () => {
    // Without the write check the change is queued; ServiceNow's own refusal at apply time still holds.
    h = await startHarness({ noWriteCheck: true });
    // ben is not in the alpha assignment group, so as ben the write is refused by the mock even once approved.
    const r = await h.call(ben, "resolve_incident", { number: "INC0010002", close_code: "x", close_notes: "y" });
    const id = r.meta.proposal_id as string;
    expect(await h.gateway.approval.approve(id, approver(carla), "r")).toMatchObject({ ok: false, code: "downstream_rejected" });
    expect(h.mock.history()).toHaveLength(0);
    expect(h.gateway.approval.get(id)!.status).toBe("failed");
  });

  it("the daily change cap is charged when an approved change is applied", async () => {
    h = await startHarness({ limits: { dailyChangesPerPerson: 1 } });
    const id = await askToResolve(h);
    expect((await h.call(alice, "add_work_note", { number: "INC0010001", note: "uses the only change" })).isError).toBe(false);
    const r = await h.gateway.approval.approve(id, approver(carla), "r");
    expect(r).toMatchObject({ ok: false, code: "limit" });
    expect(h.mock.rawRecord("incident", "INC0010002")!.state).toBe("1");
  });
});

describe("applying exactly once", () => {
  it("a repeat apply returns the first result and writes nothing more", async () => {
    h = await startHarness();
    const id = await askToResolve(h);
    const first = await h.gateway.approval.approve(id, approver(carla), "r1");
    const again = await h.gateway.approval.applyApproved(id, "r2");
    const approveAgain = await h.gateway.approval.approve(id, approver(dmitri), "r3");
    expect(first.ok && first.proposal.result).toBeTruthy();
    expect(again).toMatchObject({ ok: true, repeated: true });
    expect(approveAgain).toMatchObject({ ok: false, code: "not_pending" });
    expect(h.mock.history()).toHaveLength(1);
    expect(again.ok && again.proposal.result).toEqual(first.ok && first.proposal.result);
  });

  it("two applies at the same moment write once", async () => {
    h = await startHarness();
    const id = await askToResolve(h);
    await h.gateway.approval.recordApproval(id, approver(carla), "r");
    const results = await Promise.all([h.gateway.approval.applyApproved(id, "a"), h.gateway.approval.applyApproved(id, "b"), h.gateway.approval.applyApproved(id, "c")]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(h.mock.history()).toHaveLength(1);
  });

  it("a crash between the write and the reply is recovered on retry without a second write", async () => {
    let crash = true;
    h = await startHarness({ hooks: { afterWrite: () => { if (crash) { crash = false; throw new Error("simulated process crash"); } } } });
    const id = await askToResolve(h);
    await expect(h.gateway.approval.approve(id, approver(carla), "r1")).rejects.toThrow("simulated process crash");
    expect(h.mock.history()).toHaveLength(1);
    expect(h.gateway.approval.get(id)!.status).toBe("applying");
    const retry = await h.gateway.approval.applyApproved(id, "r2");
    expect(retry.ok).toBe(true);
    expect(retry.ok && retry.proposal.result).toMatchObject({ recovered: true, writeSeq: 1 });
    expect(h.mock.history()).toHaveLength(1);
    const again = await h.gateway.approval.applyApproved(id, "r3");
    expect(again).toMatchObject({ ok: true, repeated: true });
    expect(h.mock.history()).toHaveLength(1);
    const recs = await h.records();
    expect(recs.filter((x) => x.stage === "result" && x.proposalId === id && x.detail === "recovered_after_lost_reply")).toHaveLength(1);
  });

  it("a crash before the write is retried and writes once", async () => {
    h = await startHarness();
    const id = await askToResolve(h);
    await h.gateway.approval.recordApproval(id, approver(carla), "r");
    const store = h.gateway.proposals;
    const p = store.get(id)!;
    p.status = "applying";
    store.put(p);
    expect((await h.gateway.approval.applyApproved(id, "r")).ok).toBe(true);
    expect(h.mock.history()).toHaveLength(1);
  });
});
