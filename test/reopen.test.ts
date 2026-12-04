import { afterEach, describe, expect, it } from "vitest";
import { PEOPLE, startHarness, type Harness } from "./helpers.js";

const { alice, carla } = PEOPLE;
const NUMBER = "INC0010002";
const RESOLVE = { number: NUMBER, close_code: "Solved (Permanently)", close_notes: "Reinstalled the profile." };
const carlaAsApprover = { subject: carla, groups: ["service-desk-alpha", "hr-case-team", "team-managers"] };

let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

/** Asks to resolve the incident as alice, with an optional client request id. */
async function ask(x: Harness, clientRequestId?: string) {
  return x.call(alice, "resolve_incident", { ...RESOLVE, ...(clientRequestId ? { client_request_id: clientRequestId } : {}) });
}

/** Has carla approve a proposal, which applies it as alice. */
async function approve(x: Harness, id: string): Promise<void> {
  const r = await x.gateway.approval.approve(id, carlaAsApprover, `req-${id}`);
  expect(r.ok).toBe(true);
}

/** Puts the incident back the way it was before it was resolved, as another person would by reopening it. */
function reopen(x: Harness): void {
  x.mock.rawModify("incident", NUMBER, { state: "2", close_code: "", close_notes: "" });
}

describe("a repeat of an applied approval after the record changed back", () => {
  it("answers already applied while the record is as the change left it", async () => {
    h = await startHarness();
    const first = await ask(h);
    await approve(h, first.meta.proposal_id as string);
    const again = await ask(h);
    expect(again.meta).toMatchObject({ status: "done", proposal_id: first.meta.proposal_id, already_applied: true });
    expect(h.mock.history()).toHaveLength(1);
    expect(h.gateway.approval.get(first.meta.proposal_id as string)?.appliedVersion).toBe(h.mock.rawRecord("incident", NUMBER)!.sys_mod_count);
  });

  it("makes a new proposal once the incident is reopened, and writes nothing until that one is approved", async () => {
    h = await startHarness();
    const first = await ask(h);
    const firstId = first.meta.proposal_id as string;
    await approve(h, firstId);
    reopen(h);
    const after = await ask(h);
    expect(after.isError).toBe(false);
    expect(after.meta).toMatchObject({ verdict: "ask", status: "pending_approval" });
    expect(after.meta.proposal_id).not.toBe(firstId);
    expect(after.allText).not.toMatch(/already applied/i);
    expect(h.mock.history()).toHaveLength(1);
    expect(h.mock.rawRecord("incident", NUMBER)!.state).toBe("2");
    // The new request goes through approval like any other and is applied once.
    await approve(h, after.meta.proposal_id as string);
    expect(h.mock.rawRecord("incident", NUMBER)!.state).toBe("6");
    expect(h.mock.history()).toHaveLength(2);
  });

  it("treats an applied change whose resulting version is not known as a new request", async () => {
    h = await startHarness();
    const first = await ask(h);
    const firstId = first.meta.proposal_id as string;
    await approve(h, firstId);
    const p = h.gateway.approval.get(firstId)!;
    delete p.appliedVersion;
    await h.gateway.proposals.swap(p, "applied");
    const again = await ask(h);
    expect(again.meta).toMatchObject({ status: "pending_approval" });
    expect(again.meta.proposal_id).not.toBe(firstId);
    expect(h.mock.history()).toHaveLength(1);
  });
});

describe("a repeat of the same client request id", () => {
  it("gets the original applied result even after the record changed, and writes nothing", async () => {
    h = await startHarness();
    const pending = await ask(h, "resolve-1");
    expect(pending.meta).toMatchObject({ status: "pending_approval" });
    // A pending answer is not kept: asking again with the same id finds the same proposal.
    const stillPending = await ask(h, "resolve-1");
    expect(stillPending.meta).toMatchObject({ status: "pending_approval", proposal_id: pending.meta.proposal_id });
    await approve(h, pending.meta.proposal_id as string);
    const done = await ask(h, "resolve-1");
    expect(done.meta).toMatchObject({ status: "done", proposal_id: pending.meta.proposal_id });
    reopen(h);
    const replay = await ask(h, "resolve-1");
    expect(replay.meta).toMatchObject({ status: "done", proposal_id: pending.meta.proposal_id, replayed: true });
    expect(h.mock.history()).toHaveLength(1);
    expect(h.mock.rawRecord("incident", NUMBER)!.state).toBe("2");
    // A new client request id for the same change on the reopened record is a new request.
    const fresh = await ask(h, "resolve-2");
    expect(fresh.meta).toMatchObject({ status: "pending_approval" });
    expect(fresh.meta.proposal_id).not.toBe(pending.meta.proposal_id);
  });

  it("refuses the same client request id for a different change", async () => {
    h = await startHarness();
    await ask(h, "resolve-3");
    const other = await h.call(alice, "resolve_incident", { ...RESOLVE, close_notes: "Something else.", client_request_id: "resolve-3" });
    // The pending answer was not kept, so the id is free again: a different change gets its own proposal, not a replay.
    expect(other.meta).toMatchObject({ status: "pending_approval" });
    const id = other.meta.proposal_id as string;
    await approve(h, id);
    await h.call(alice, "resolve_incident", { ...RESOLVE, close_notes: "Something else.", client_request_id: "resolve-3" });
    const mismatch = await ask(h, "resolve-3");
    expect(mismatch.meta).toMatchObject({ verdict: "deny", rule: "idempotency.mismatch" });
  });
});
