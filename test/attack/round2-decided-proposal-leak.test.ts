import { afterEach, describe, expect, it } from "vitest";
import { type ApproverHarness, csrfOf, startApprover } from "../approver-harness.js";
import { PEOPLE } from "../helpers.js";

const { alice, ben, carla, dmitri } = PEOPLE;
let a: ApproverHarness | undefined;
afterEach(async () => { await a?.close(); a = undefined; });

/** Has a person's agent ask to resolve an incident and returns the proposal id. */
async function ask(x: ApproverHarness, person: string, number: string): Promise<string> {
  const r = await x.h.call(person, "resolve_incident", { number, close_code: "Solved (Permanently)", close_notes: "Done." });
  return r.meta.proposal_id as string;
}

/**
 * A proposal someone may not see must look exactly like one that does not exist, also when posting to it. Posting to
 * a proposal that was already decided answered "already decided" before any visibility check, telling anyone signed
 * in that the id exists and what happened to it.
 */
describe("attack round 2: posting to a decided proposal", () => {
  it("someone who may not see the proposal gets the same answer as for a proposal that does not exist", async () => {
    a = await startApprover();
    // The HR incident is readable only by the HR case team: dmitri is an approver but cannot read it.
    const hr = await ask(a, carla, "INC0010006");
    expect((await a.h.gateway.approval.reject(hr, { subject: "someone.else", groups: ["team-managers"] }, "r0")).ok).toBe(true);
    const { browser, landed } = await a.signIn(dmitri);
    const csrf = csrfOf(landed.text);
    const decided = await browser.request(`${a.url}/proposals/${hr}/approve`, { form: { csrf, hash: "0".repeat(64) } });
    const missing = await browser.request(`${a.url}/proposals/prp_000000000000/approve`, { form: { csrf, hash: "0".repeat(64) } });
    expect(decided.status).toBe(missing.status);
    expect(decided.text).toBe(missing.text);

    // Someone without an approver group learns nothing about a decided proposal either.
    const own = await ask(a, alice, "INC0010002");
    expect((await a.h.gateway.approval.reject(own, { subject: "someone.else", groups: ["team-managers"] }, "r1")).ok).toBe(true);
    const nobody = await a.signIn(ben);
    const benDecided = await nobody.browser.request(`${a.url}/proposals/${own}/reject`, { form: { csrf: csrfOf(nobody.landed.text), hash: "0".repeat(64) } });
    expect(benDecided.status).toBe(404);
  });

  it("an approver who may see the proposal is still told it was already decided", async () => {
    a = await startApprover();
    const id = await ask(a, alice, "INC0010002");
    expect((await a.h.gateway.approval.recordApproval(id, { subject: carla, groups: ["team-managers"] }, "r0")).ok).toBe(true);
    const { browser, landed } = await a.signIn(dmitri);
    const r = await browser.request(`${a.url}/proposals/${id}/approve`, { form: { csrf: csrfOf(landed.text), hash: "0".repeat(64) } });
    expect(r.status).toBe(409);
    expect(r.text).toContain("already been decided");
  });
});
