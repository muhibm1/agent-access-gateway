import { describe, expect, it } from "vitest";
import { readRecords } from "../../src/audit.js";
import { caller, rig } from "./setup.js";

describe("attack: audit result write fails after a create", () => {
  it("a created incident exists in history with no audit record that identifies it (and the caller is told ok)", async () => {
    const r = await rig({
      wrapSink: (inner) => ({
        append: async (l: string) => { if (l.includes('"stage":"result"')) throw new Error("disk full"); await inner.append(l); },
        readAll: () => inner.readAll(),
      }),
    });
    const out = await r.gw.pipeline.call(caller("alice.okafor"), "c1", "create_incident", { short_description: "Printer broken" });
    const hist = r.mock.history();
    expect(hist).toHaveLength(1);
    const recs = await readRecords(r.sink);
    const matching = recs.filter((x) => x.writeSeq === hist[0]!.seq || x.recordId === hist[0]!.sysId || x.recordId === hist[0]!.number);
    // Guarantee 6: every write in the history has an audit record.
    expect(matching.length).toBeGreaterThan(0);
    // Fail closed: a write that could not be fully audited should not be reported as done.
    expect(out.ok).toBe(false);
  });
});
