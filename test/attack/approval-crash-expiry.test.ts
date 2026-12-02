import { describe, expect, it } from "vitest";
import { readRecords } from "../../src/audit.js";
import { caller, rig } from "./setup.js";

describe("attack: crash after write, retry after expiry", () => {
  it("a write that landed is recorded as a void approval, with no audited result", async () => {
    let crash = true;
    const r = await rig({ ttl: 60, hooks: { afterWrite: () => { if (crash) { crash = false; throw new Error("simulated crash after write"); } } } });
    const ask = await r.gw.pipeline.call(caller("alice.okafor"), "p1", "resolve_incident", { number: "INC0010002", close_code: "Solved (Permanently)", close_notes: "Fixed." });
    const id = ask.meta.proposal_id as string;
    await expect(r.gw.approval.approve(id, { subject: "carla.mendes", groups: ["team-managers"] }, "a1")).rejects.toThrow();
    const hist = r.mock.history();
    expect(hist).toHaveLength(1); // the change landed

    r.clock.advanceSeconds(120); // the recovery retry happens after the proposal TTL
    const retry = await r.gw.approval.applyApproved(id, "a2");

    const recs = await readRecords(r.sink);
    // The gateway should recognise its own earlier write (correlation id) before judging expiry.
    expect(retry.ok).toBe(true);
    expect(r.gw.approval.get(id)!.status).toBe("applied");
    expect(recs.some((x) => x.writeSeq === hist[0]!.seq)).toBe(true);
  });
});
