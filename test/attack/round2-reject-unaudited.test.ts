import { describe, expect, it } from "vitest";
import { readRecords } from "../../src/audit.js";
import { caller } from "./setup.js";
import { round2Rig } from "./round2-setup.js";

const RESOLVE = { number: "INC0010002", close_code: "Solved (Permanently)", close_notes: "Fixed." };
const CARLA = { subject: "carla.mendes", groups: ["team-managers"] };

describe("attack round 2: a rejection the audit log cannot take", () => {
  it("is not kept: the proposal stays pending and the caller is told the audit log is unavailable", async () => {
    let auditDown = false;
    const r = await round2Rig({
      wrapSink: (inner) => ({
        append: async (l: string) => { if (auditDown && l.includes("approval.rejected")) throw new Error("disk full"); await inner.append(l); },
        readAll: () => inner.readAll(),
      }),
    });
    const ask = await r.gw.pipeline.call(caller("alice.okafor"), "q1", "resolve_incident", RESOLVE);
    const id = ask.meta.proposal_id as string;

    auditDown = true;
    const out = await r.gw.approval.reject(id, CARLA, "r1").catch((e: unknown) => ({ ok: "threw", error: String(e) }));
    // A decision that is not in the audit log must not take effect.
    expect(r.gw.approval.get(id)!.status).toBe("pending");
    expect(out).toMatchObject({ ok: false, code: "audit_unavailable" });
    expect((await readRecords(r.sink)).some((x) => x.ruleId === "approval.rejected")).toBe(false);

    // Once the audit log is back the same rejection is kept and recorded.
    auditDown = false;
    const again = await r.gw.approval.reject(id, CARLA, "r2");
    expect(again.ok).toBe(true);
    expect(r.gw.approval.get(id)!.status).toBe("rejected");
    expect((await readRecords(r.sink)).filter((x) => x.ruleId === "approval.rejected" && x.proposalId === id)).toHaveLength(1);
  });
});
