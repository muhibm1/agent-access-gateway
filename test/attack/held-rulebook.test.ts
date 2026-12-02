import { describe, expect, it } from "vitest";
import { caller, rig } from "./setup.js";

describe("held: rulebook and identity probes that are refused", () => {
  it("field-name and value disguises, proto keys, identity in args, and unknown tools change nothing", async () => {
    const r = await rig();
    const a = caller("alice.okafor");
    const tries: Array<[string, Record<string, unknown>]> = [
      ["update_incident", { number: "INC0010002", fields: { state: "6" } }],
      ["update_incident", { number: "INC0010002", fields: { State: "6" } }],
      ["update_incident", { number: "INC0010002", fields: { " assigned_to": "alice.okafor" } }],
      ["update_incident", { number: "INC0010002", fields: { "assigned_to​": "alice.okafor" } }],
      ["update_incident", { number: "INC0010002", fields: JSON.parse('{"__proto__":"x","priority":"2 "}') }],
      ["update_incident", { number: "INC0010002", fields: { constructor: "x" } }],
      ["update_incident", { number: "INC0010002", fields: { priority: "１" } }],
      ["update_incident", { number: "INC0010002", fields: { priority: "001" } }],
      ["update_incident", { number: "INC0010002", fields: { urgency: "1", impact: "1" } }],
      ["update_incident", { number: "INC0010002", fields: { close_code: "x" } }],
      ["get_incident", { number: "INC0010006", subject: "carla.mendes", as: "carla.mendes" }],
      ["approve_proposal", { id: "x" }],
      ["UPDATE_INCIDENT", { number: "INC0010002", fields: { state: "6" } }],
    ];
    const outs = [];
    for (const [t, args] of tries) outs.push(await r.gw.pipeline.call(a, "h", t, args));
    // Only the fullwidth-1 priority becomes a pending ask; nothing is written.
    expect(r.mock.history()).toHaveLength(0);
    expect(outs.filter((o) => o.ok).every((o) => o.meta.verdict === "ask")).toBe(true);
    expect(outs[10]!.ok).toBe(false); // alice cannot read the HR incident by naming carla in args
  });
});
