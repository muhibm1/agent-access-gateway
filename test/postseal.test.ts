import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { RestServiceNowClient } from "../src/servicenow/rest.js";
import { PEOPLE, startHarness, type Harness } from "./helpers.js";

const { alice, ben, carla, dmitri, tomas, hana } = PEOPLE;

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe("ServiceNow is asked before a change is queued for approval", () => {
  it("a contractor asking to resolve a ticket is refused at once, with nothing queued and nothing written", async () => {
    h = await startHarness();
    const r = await h.call(tomas, "resolve_incident", { number: "INC0010003", close_code: "Solved", close_notes: "Login works now." });
    expect(r.isError).toBe(true);
    expect(r.meta.status).toBe("refused_by_servicenow");
    expect(r.meta.proposal_id).toBeUndefined();
    expect(String(r.meta.message)).toMatch(/Nothing was queued for approval/);
    expect(h.gateway.approval.list()).toHaveLength(0);
    expect(h.mock.history()).toHaveLength(0);
  });

  it("an ordinary employee asking to reassign a ticket is refused at once", async () => {
    h = await startHarness();
    const r = await h.call(hana, "update_incident", { number: "INC0010001", fields: { assigned_to: hana } });
    expect(r.isError).toBe(true);
    expect(r.meta.proposal_id).toBeUndefined();
    expect(h.gateway.approval.list()).toHaveLength(0);
  });

  it("the refusal is written to the audit log as a check before queueing", async () => {
    h = await startHarness();
    await h.call(ben, "resolve_incident", { number: "INC0010002", close_code: "x", close_notes: "y" });
    const lines = readFileSync(h.auditPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.stage === "result" && l.tool === "resolve_incident");
    expect(lines.at(-1)).toMatchObject({ detail: "precheck.refused", downstreamStatus: 403 });
  });

  it("a change the person may make is still queued and applies once after approval", async () => {
    h = await startHarness();
    const r = await h.call(alice, "resolve_incident", { number: "INC0010002", close_code: "Solved", close_notes: "Done." });
    expect(r.meta.status).toBe("pending_approval");
    const id = r.meta.proposal_id as string;
    const approved = await h.gateway.approval.approve(id, { subject: carla, groups: ["service-desk-alpha", "hr-case-team", "team-managers"] }, "r");
    expect(approved.ok).toBe(true);
    expect(h.mock.history()).toHaveLength(1);
  });
});

describe("the REST client's write check", () => {
  it("answers unknown and calls nothing when no write check path is set", async () => {
    let calls = 0;
    const client = new RestServiceNowClient({ baseUrl: "https://example.service-now.com", fetch: (async () => { calls++; throw new Error("no call expected"); }) as typeof fetch });
    const who = { subject: alice, bearerToken: "t" } as never;
    expect(await client.checkWrite(who, "incident", "0".repeat(32), { state: "6" })).toBe("unknown");
    expect(calls).toBe(0);
  });

  it("refuses a write check path that is not a scripted REST path", () => {
    expect(() => new RestServiceNowClient({ baseUrl: "https://example.service-now.com", writeCheckPath: "https://evil.example/x" })).toThrow(/write check path/);
    expect(() => new RestServiceNowClient({ baseUrl: "https://example.service-now.com", writeCheckPath: "/api/now/../x" })).toThrow(/write check path/);
  });

  it("treats an unreadable reply as unavailable, never as allowed", async () => {
    const client = new RestServiceNowClient({
      baseUrl: "https://example.service-now.com", writeCheckPath: "/api/x_aag/write_check/v1/check",
      fetch: (async () => new Response(JSON.stringify({ result: { allowed: "yes" } }), { status: 200 })) as typeof fetch,
    });
    const who = { subject: alice, bearerToken: "t" } as never;
    await expect(client.checkWrite(who, "incident", "0".repeat(32), { state: "6" })).rejects.toThrow(/cannot read/);
  });
});

describe("search_change_requests", () => {
  it("finds a person's own change request by words in its title, without a number", async () => {
    h = await startHarness();
    const r = await h.call(alice, "search_change_requests", { query: "laptop image" });
    expect(r.isError).toBe(false);
    const text = JSON.stringify(r.data);
    expect(text).toContain("CHG0030003");
    expect(text).not.toContain("CHG0030001");
  });

  it("shows only what ServiceNow lets the person see", async () => {
    h = await startHarness();
    const mine = JSON.stringify((await h.call(hana, "search_change_requests", {})).data);
    expect(mine).toContain("CHG0030008");
    for (const other of ["CHG0030001", "CHG0030003", "CHG0030006", "CHG0030007"]) expect(mine).not.toContain(other);
    const manager = JSON.stringify((await h.call(dmitri, "search_change_requests", { limit: 25 })).data);
    for (const n of ["CHG0030001", "CHG0030003", "CHG0030008"]) expect(manager).toContain(n);
  });
});
