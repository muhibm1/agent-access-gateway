import { describe, expect, it } from "vitest";
import { type AuditRecord, verifyChain } from "../../src/audit.js";
import { sha256 } from "../../src/util.js";
import { caller, rig } from "./setup.js";

/** Rebuilds the prev links of a list of JSON lines from a given index onward, as anyone with file access can. */
function rechain(lines: string[], from: number): string[] {
  const out = [...lines];
  for (let i = from; i < out.length; i++) {
    const rec = JSON.parse(out[i]!) as AuditRecord;
    rec.prev = i === 0 ? "0".repeat(64) : sha256(out[i - 1]!);
    out[i] = JSON.stringify(rec);
  }
  return out;
}

describe("attack: audit tampering", () => {
  it("editing the LAST audit line is not detected by verifyChain()", async () => {
    const r = await rig();
    await r.gw.pipeline.call(caller("alice.okafor"), "x1", "whoami", {});
    await r.gw.pipeline.call(caller("alice.okafor"), "x2", "delete_everything", {});
    const lines = [...r.sink.lines];
    expect(verifyChain(lines).ok).toBe(true);
    const last = JSON.parse(lines[lines.length - 1]!) as AuditRecord;
    last.verdict = "allow"; last.ruleId = "R00-whoami"; last.tool = "whoami";
    const edited = [...lines.slice(0, -1), JSON.stringify(last)];
    expect(verifyChain(edited).ok).toBe(false);
  });

  it("rewriting a MIDDLE line and re-linking the rest (unkeyed hash chain) is not detected", async () => {
    const r = await rig();
    for (let i = 0; i < 5; i++) await r.gw.pipeline.call(caller("alice.okafor"), `y${i}`, "add_work_note", { number: "INC0010002", note: `n${i}` });
    const lines = [...r.sink.lines];
    expect(verifyChain(lines).ok).toBe(true);
    const rec = JSON.parse(lines[2]!) as AuditRecord;
    rec.subject = "ben.lindqvist"; // blame someone else for a write
    const tampered = rechain([...lines.slice(0, 2), JSON.stringify(rec), ...lines.slice(3)], 3);
    expect(verifyChain(tampered).ok).toBe(false);
  });
});
