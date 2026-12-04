import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MemoryProposalStore } from "../../src/approval.js";
import { ManualClock } from "../../src/clock.js";
import { defaultRulebookPath } from "../../src/gateway.js";
import { MockServiceNow } from "../../src/servicenow/mock/instance.js";
import { START } from "../helpers.js";
import { caller } from "./setup.js";
import { round2Rig } from "./round2-setup.js";

const RESOLVE = { number: "INC0010002", close_code: "Solved (Permanently)", close_notes: "Fixed." };

/** Writes the shipped rulebook with a narrower list of approver groups, as an operator mounting a new rulebook would. */
function narrowedRulebook(approverGroups: string[]): string {
  const data = JSON.parse(readFileSync(defaultRulebookPath(), "utf8")) as { version: string; approverGroups: string[] };
  data.version = "2026-12-04.narrowed";
  data.approverGroups = approverGroups;
  const path = join(mkdtempSync(join(tmpdir(), "aag-rulebook-")), "rulebook.json");
  writeFileSync(path, JSON.stringify(data));
  return path;
}

/**
 * The approval page and the MCP endpoint are separate processes that each load a rulebook. When the rulebook in force
 * at the MCP endpoint no longer names an approver's group (it was narrowed, or the page still runs the old one), an
 * approval that person recorded must not be applied.
 */
async function twoProcesses() {
  const clock = new ManualClock(START);
  const mock = new MockServiceNow(clock);
  const store = new MemoryProposalStore();
  const page = await round2Rig({ clock, mock, proposalStore: store });
  const mcp = await round2Rig({ clock, mock, proposalStore: store, rulebookPath: narrowedRulebook(["team-managers"]) });
  return { page, mcp, mock };
}

describe("attack round 2: approver groups at apply time", () => {
  it("an approval by someone the rulebook in force no longer lets approve is not applied", async () => {
    const { page, mcp, mock } = await twoProcesses();
    const alice = caller("alice.okafor");
    const ask = await mcp.gw.pipeline.call(alice, "q1", "resolve_incident", RESOLVE);
    const id = ask.meta.proposal_id as string;
    // dmitri is a change manager: an approver under the page's (shipped) rulebook, not under the one the endpoint runs.
    const approved = await page.gw.approval.recordApproval(id, { subject: "dmitri.volkov", groups: ["change-managers"] }, "a1");
    expect(approved.ok).toBe(true);

    const retry = await mcp.gw.pipeline.call(alice, "q2", "resolve_incident", RESOLVE);
    expect(mock.history()).toHaveLength(0);
    expect(retry.meta.status).toBe("not_applied");
    expect(retry.meta.code).toBe("approver_not_authorized");
    expect(mcp.gw.approval.get(id)!.status).toBe("void");
  });

  it("an approval by someone the rulebook in force still names as an approver is applied once", async () => {
    const { page, mcp, mock } = await twoProcesses();
    const alice = caller("alice.okafor");
    const ask = await mcp.gw.pipeline.call(alice, "q1", "resolve_incident", RESOLVE);
    const id = ask.meta.proposal_id as string;
    expect((await page.gw.approval.recordApproval(id, { subject: "carla.mendes", groups: ["team-managers"] }, "a1")).ok).toBe(true);

    const retry = await mcp.gw.pipeline.call(alice, "q2", "resolve_incident", RESOLVE);
    expect(retry.meta.status).toBe("done");
    expect(mock.history()).toHaveLength(1);
    expect(mcp.gw.approval.get(id)).toMatchObject({ status: "applied", approver: "carla.mendes", approverGroups: ["team-managers"] });
  });
});
