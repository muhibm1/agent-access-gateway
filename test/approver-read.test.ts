import { afterEach, describe, expect, it } from "vitest";
import { PEOPLE, startHarness, type Harness } from "./helpers.js";

const { alice, carla, dmitri } = PEOPLE;
let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

const manager = (name: string) => ({ subject: name, groups: ["team-managers"] });

describe("an approver must be able to read the record", () => {
  it("admits: an approver who can read the record approves and the change lands", async () => {
    h = await startHarness();
    const ask = await h.call(alice, "resolve_incident", { number: "INC0010002", close_code: "Solved (Permanently)", close_notes: "Fixed." });
    const r = await h.gateway.approval.approve(ask.meta.proposal_id as string, manager(carla), "ar1");
    expect(r.ok).toBe(true);
    expect(h.mock.history()).toHaveLength(1);
  });

  it("denies: an approver in an approver group who cannot see the confidential record is refused, and nothing changes", async () => {
    h = await startHarness();
    // The HR incident is visible only to the HR case team, which carla belongs to and dmitri does not.
    const ask = await h.call(carla, "resolve_incident", { number: "INC0010006", close_code: "Solved (Permanently)", close_notes: "Answered." });
    expect(ask.meta).toMatchObject({ verdict: "ask" });
    const id = ask.meta.proposal_id as string;
    const r = await h.gateway.approval.approve(id, manager(dmitri), "ar2");
    expect(r).toMatchObject({ ok: false, code: "approver_cannot_read" });
    expect(h.gateway.approval.get(id)!.status).toBe("pending");
    expect(h.mock.history()).toHaveLength(0);
    expect((await h.records()).some((x) => x.ruleId === "approval.approver_cannot_read" && x.approver === dmitri)).toBe(true);
  });
});
