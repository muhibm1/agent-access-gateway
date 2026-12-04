import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { verifyChain } from "../src/audit.js";
import { type ApproverHarness, csrfOf, hashOf, startApprover } from "./approver-harness.js";
import { PEOPLE } from "./helpers.js";

const { alice, carla } = PEOPLE;
let a: ApproverHarness | undefined;
afterEach(async () => { await a?.close(); a = undefined; });

describe("end to end: agent asks, manager approves on the page, agent's retry applies once", () => {
  it("resolve_incident lands exactly once and the audit chain verifies", async () => {
    a = await startApprover();
    const args = { number: "INC0010002", close_code: "Solved (Permanently)", close_notes: "Replaced the network cable." };

    const asked = await a.h.call(alice, "resolve_incident", args);
    expect(asked.meta).toMatchObject({ verdict: "ask", status: "pending_approval" });
    const id = asked.meta.proposal_id as string;

    const { browser, landed } = await a.signIn(carla);
    expect(landed.text).toContain(`/proposals/${id}`);
    const detail = await browser.go(`${a.url}/proposals/${id}`);
    expect(detail.text).toContain("Replaced the network cable.");
    const approved = await browser.request(`${a.url}/proposals/${id}/approve`, { form: { csrf: csrfOf(detail.text), hash: hashOf(detail.text) } });
    expect(approved.status).toBe(200);
    expect(a.h.mock.history()).toHaveLength(0);

    const applied = await a.h.call(alice, "resolve_incident", args);
    expect(applied.isError).toBe(false);
    expect(applied.meta).toMatchObject({ verdict: "ask", status: "done", proposal_id: id, approver: carla, already_applied: false });
    expect(a.h.mock.history()).toHaveLength(1);
    expect(a.h.mock.history()[0]).toMatchObject({ number: "INC0010002", actor: alice });
    expect(a.h.mock.rawRecord("incident", "INC0010002")).toMatchObject({ state: "6", close_notes: "Replaced the network cable." });

    const again = await Promise.all([a.h.call(alice, "resolve_incident", args), a.h.call(alice, "resolve_incident", args)]);
    for (const r of again) expect(r.meta).toMatchObject({ status: "done", proposal_id: id, already_applied: true });
    expect(a.h.mock.history()).toHaveLength(1);
    expect(a.h.gateway.approval.get(id)).toMatchObject({ status: "applied", approver: carla });
    // The page no longer offers it.
    expect((await browser.go(`${a.url}/proposals`)).text).not.toContain(id);

    const recs = await a.h.records();
    const write = recs.filter((r) => r.writeSeq !== null);
    expect(write).toHaveLength(1);
    expect(write[0]).toMatchObject({ stage: "result", subject: alice, approver: carla, proposalId: id, writeSeq: a.h.mock.history()[0]!.seq });
    for (const rule of ["approver.signin", "approver.view", "approval.recorded"]) expect(recs.some((r) => r.ruleId === rule)).toBe(true);
    const lines = readFileSync(a.h.auditPath, "utf8").trim().split("\n");
    expect(verifyChain(lines)).toMatchObject({ ok: true, records: lines.length });
  });
});
