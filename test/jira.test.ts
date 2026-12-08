import { afterEach, describe, expect, it } from "vitest";
import { JiraIdentity, StaticJiraAccounts } from "../src/jira/identity.js";
import { adf, adfText, issueRow, makeJiraCredential, RestJiraClient } from "../src/jira/rest.js";
import { RoutedBackend } from "../src/jira/router.js";
import { callWithToken, GROUPS, PEOPLE, startHarness, type Harness } from "./helpers.js";
import { FakeJira, JIRA_SITE, type FakeJiraUser } from "./fakes/jira-http.js";

const { alice, ben, carla, hana } = PEOPLE;
const approverOf = (name: string) => ({ subject: name, groups: GROUPS[name] ?? [] });

// Alice and Carla work in OPS. Ben can see SEC only. Hana has never linked a Jira account.
const USERS: FakeJiraUser[] = [
  { email: "alice@example.test", apiToken: "alice-jira-token-0001", accountId: "acc-alice", displayName: "Alice Okafor", browse: ["OPS"], change: ["OPS"] },
  { email: "carla@example.test", apiToken: "carla-jira-token-0001", accountId: "acc-carla", displayName: "Carla Mendes", browse: ["OPS", "SEC"], change: ["OPS"] },
  { email: "ben@example.test", apiToken: "ben-jira-token-00001", accountId: "acc-ben", displayName: "Ben Lindqvist", browse: ["SEC", "OPS"], change: ["SEC"] },
];
const LINKED: Record<string, { email: string; apiToken: string }> = {
  [alice]: { email: USERS[0]!.email, apiToken: USERS[0]!.apiToken },
  [carla]: { email: USERS[1]!.email, apiToken: USERS[1]!.apiToken },
  [ben]: { email: USERS[2]!.email, apiToken: USERS[2]!.apiToken },
};

let h: Harness | undefined;
let jira: FakeJira;
afterEach(async () => { await h?.close(); h = undefined; });

/** A gateway with the ServiceNow mock and the fake Jira side by side, behind the shipped rulebook. */
async function start(opts: Parameters<typeof startHarness>[0] = {}): Promise<Harness> {
  jira = new FakeJira(USERS);
  jira.seed("OPS", "VPN drops every hour", { assignee: "acc-alice", description: "Since Monday." });
  jira.seed("OPS", "Printer on floor 3 offline");
  jira.seed("SEC", "Rotate the build server keys");
  const client = new RestJiraClient({ baseUrl: JIRA_SITE, fetch: jira.fetch });
  return startHarness({ ...opts, wrapBackend: (sn) => new RoutedBackend(sn, client, new JiraIdentity(new StaticJiraAccounts(LINKED))) });
}

describe("Jira behind the gateway: reads", () => {
  it("each person sees only what Jira lets them see, with their own account", async () => {
    h = await start();
    const mine = await h.call(alice, "search_jira_issues", { project: "OPS" });
    expect(mine.meta.verdict).toBe("allow");
    expect((mine.data as { issues: Array<{ key: string }> }).issues.map((i) => i.key).sort()).toEqual(["OPS-1", "OPS-2"]);
    // Alice cannot browse SEC, so Jira answers as if it did not exist.
    const hidden = await h.call(alice, "get_jira_issue", { key: "SEC-1" });
    expect(hidden.isError).toBe(true);
    expect(JSON.stringify(hidden)).not.toContain("build server");
    // Every call carried the caller's own credential; no other account was ever used.
    const accounts = [...jira.authSeen].map((a) => Buffer.from(a.slice(6), "base64").toString("utf8").split(":")[0]);
    expect(new Set(accounts)).toEqual(new Set([USERS[0]!.email]));
  });

  it("a person with no linked Jira account is refused and never acts through someone else's", async () => {
    h = await start();
    const r = await h.call(hana, "search_jira_issues", {});
    expect(r.isError).toBe(true);
    expect(jira.authSeen.size).toBe(0);
  });

  it("only-mine search and text search work, and issue text is wrapped as untrusted data", async () => {
    h = await start();
    const r = await h.call(alice, "search_jira_issues", { mine: true, query: "vpn" });
    expect((r.data as { issues: Array<{ key: string; description: string }> }).issues).toMatchObject([{ key: "OPS-1", description: "Since Monday." }]);
    expect(r.allText).toContain("UNTRUSTED_DATA_BEGIN");
  });

  it("ServiceNow tools still go to ServiceNow", async () => {
    h = await start();
    const r = await h.call(alice, "get_incident", { number: "INC0010001" });
    expect(r.isError).toBe(false);
    expect(jira.authSeen.size).toBe(0);
  });
});

describe("Jira behind the gateway: changes", () => {
  it("a comment is written once, as the person, with its correlation id in the same request", async () => {
    h = await start();
    const r = await h.call(alice, "comment_jira_issue", { key: "OPS-1", comment: "Looking at the VPN logs now.", client_request_id: "c-1" });
    expect(r.meta).toMatchObject({ verdict: "allow", rule: "R13-comment-jira-issue", status: "done" });
    const again = await h.call(alice, "comment_jira_issue", { key: "OPS-1", comment: "Looking at the VPN logs now.", client_request_id: "c-1" });
    expect(again.meta.replayed).toBe(true);
    const issue = jira.issues.get("OPS-1")!;
    expect(issue.comments).toEqual([{ author: "acc-alice", body: "Looking at the VPN logs now." }]);
    const intent = (await h.records()).find((x) => x.stage === "intent" && x.table === "jira_issue");
    expect(Object.keys(issue.properties)).toEqual([`aag.write.${intent!.correlationId}`]);
  });

  it("the rulebook narrows Jira below what the person could do there", async () => {
    h = await start();
    // Jira would let Alice create a Highest priority issue; the rulebook does not.
    const high = await h.call(alice, "create_jira_issue", { project: "OPS", summary: "Everything is down", priority: "Highest" });
    expect(high.meta.verdict).toBe("deny");
    // A read-only agent application cannot comment, whoever it acts for.
    const ro = await callWithToken(h, await h.token(alice, { azp: "agent-readonly" }), "comment_jira_issue", { key: "OPS-1", comment: "x" });
    expect(ro.meta).toMatchObject({ verdict: "deny", rule: "D04-read-only-agent-apps" });
    expect(jira.history).toHaveLength(0);
  });

  it("creating an issue lands once and is labelled so a lost reply can be found", async () => {
    h = await start();
    jira.loseNextWriteReply = true;
    // The reply is lost, so the gateway looks for the write by its label before saying anything, and finds it.
    const lost = await h.call(alice, "create_jira_issue", { project: "OPS", summary: "Badge reader broken", client_request_id: "new-1" });
    expect(lost.meta).toMatchObject({ status: "done", recovered: true, number: "OPS-3" });
    const retry = await h.call(alice, "create_jira_issue", { project: "OPS", summary: "Badge reader broken", client_request_id: "new-1" });
    expect(retry.meta).toMatchObject({ status: "done", replayed: true });
    expect([...jira.issues.values()].filter((i) => i.summary === "Badge reader broken")).toHaveLength(1);
    expect(jira.history.filter((w) => w.kind === "create")).toHaveLength(1);
  });

  it("moving to Done waits for a different person's approval of that exact change, then applies once", async () => {
    h = await start();
    const asked = await h.call(alice, "transition_jira_issue", { key: "OPS-1", status: "Done" });
    expect(asked.meta).toMatchObject({ verdict: "ask", rule: "R16-close-jira-issue-needs-approval", status: "pending_approval" });
    expect(jira.issues.get("OPS-1")!.status).toBe("To Do");
    const id = asked.meta.proposal_id as string;
    expect(await h.gateway.approval.approve(id, approverOf(alice), "self")).toMatchObject({ ok: false, code: "self_approval" });
    expect((await h.gateway.approval.approve(id, approverOf(carla), "ok")).ok).toBe(true);
    expect(jira.issues.get("OPS-1")!.status).toBe("Done");
    // Asking again after the approval is answered from the approval record: nothing is moved twice.
    const again = await h.call(alice, "transition_jira_issue", { key: "OPS-1", status: "Done" });
    expect(again.meta).toMatchObject({ status: "done", already_applied: true });
    expect(jira.history.filter((w) => w.kind === "transition")).toEqual([expect.objectContaining({ by: "acc-alice", key: "OPS-1" })]);
  });

  it("an approval is void when the issue changed in Jira after the request", async () => {
    h = await start();
    const id = (await h.call(alice, "update_jira_issue", { key: "OPS-2", priority: "Highest" })).meta.proposal_id as string;
    expect(id).toBeTruthy();
    jira.touch("OPS-2", "Printer on floor 3 offline (moved)");
    await h.gateway.approval.approve(id, approverOf(carla), "ok");
    expect(h.gateway.approval.get(id)).toMatchObject({ status: "void", reason: "record_changed" });
    expect(jira.issues.get("OPS-2")!.priority).toBe("Medium");
  });

  it("a change Jira would refuse the person is refused before it is queued for approval", async () => {
    h = await start();
    // Ben may see OPS but not change it.
    const r = await h.call(ben, "transition_jira_issue", { key: "OPS-1", status: "Done" });
    expect(r.isError).toBe(true);
    expect(h.gateway.approval.list?.() ?? []).toHaveLength(0);
    expect(jira.history).toHaveLength(0);
  });

  it("a status the workflow cannot reach is reported as a workflow gap, not a permission refusal", async () => {
    h = await start();
    jira.unreachable.add("In Progress");
    const r = await h.call(alice, "transition_jira_issue", { key: "OPS-1", status: "In Progress" });
    expect(r.isError).toBe(true);
    expect(r.meta).toMatchObject({ status: "refused_by_servicenow", downstream_status: 409 });
    expect(String(r.meta.message)).toContain("workflow has no step");
    expect(jira.history).toHaveLength(0);
    // Ben, who may not move OPS issues at all, still gets the permission answer.
    const b = await h.call(ben, "transition_jira_issue", { key: "OPS-1", status: "In Progress" });
    expect(b.meta).toMatchObject({ downstream_status: 403 });
  });

  it("a crash after an approved write is recovered from Jira's own marker, not written twice", async () => {
    let crash = true;
    h = await start({ hooks: { afterWrite: () => { if (crash) { crash = false; throw new Error("simulated crash after write"); } } } });
    const id = (await h.call(alice, "transition_jira_issue", { key: "OPS-2", status: "Done" })).meta.proposal_id as string;
    await h.gateway.approval.approve(id, approverOf(carla), "a").catch(() => undefined);
    await h.gateway.approval.applyApproved(id, "b");
    expect(h.gateway.approval.get(id)).toMatchObject({ status: "applied", result: { recovered: true } });
    expect(jira.history.filter((w) => w.kind === "transition")).toHaveLength(1);
  });

  it("no Jira token appears in the audit log or the gateway's logs", async () => {
    h = await start();
    await h.call(alice, "comment_jira_issue", { key: "OPS-1", comment: "note" });
    await h.call(alice, "get_jira_issue", { key: "OPS-1" });
    const everything = JSON.stringify(await h.records()) + h.logs.join("\n");
    for (const u of USERS) expect(everything).not.toContain(u.apiToken);
  });
});

describe("Jira client pieces", () => {
  it("hides the token from JSON and enumeration", () => {
    const c = makeJiraCredential("alice", "a@example.test", "secret-token-value");
    expect(JSON.stringify(c)).not.toContain("secret-token-value");
    expect(Object.keys(c)).not.toContain("apiToken");
    expect(c.apiToken).toBe("secret-token-value");
  });

  it("refuses a site that is not https or carries credentials", () => {
    expect(() => new RestJiraClient({ baseUrl: "http://x.atlassian.net" })).toThrow();
    expect(() => new RestJiraClient({ baseUrl: "https://u:p@x.atlassian.net" })).toThrow();
  });

  it("round-trips plain text through Atlassian Document Format and hides its own marker labels", () => {
    expect(adfText(adf("one\n\ntwo"))).toBe("one\n\ntwo");
    expect(issueRow({ id: "1", key: "OPS-1", fields: { labels: ["aag-x", "network"], updated: "2026-12-01T00:00:00Z" } })).toMatchObject({ labels: "network", sys_mod_count: "2026-12-01T00:00:00Z" });
  });

  it("rejects issue keys and JQL values that could change the query", async () => {
    const j = new FakeJira(USERS);
    const c = new RestJiraClient({ baseUrl: JIRA_SITE, fetch: j.fetch });
    const who = makeJiraCredential(alice, USERS[0]!.email, USERS[0]!.apiToken);
    await expect(c.get(who, "jira_issue", "OPS-1/../../myself")).rejects.toMatchObject({ status: 400 });
    await expect(c.query(who, "jira_issue", { where: { project: 'OPS" OR project = "SEC' } })).rejects.toMatchObject({ status: 400 });
    await expect(c.get(who, "incident", "OPS-1")).rejects.toMatchObject({ status: 400 });
  });
});

describe("Jira tool list", () => {
  it("adds exactly six Jira tools, none of them an approve, delete or admin tool", async () => {
    h = await start();
    const jiraNames = h.gateway.tools.map((t) => t.name).filter((n) => n.includes("jira")).sort();
    expect(jiraNames).toEqual(["comment_jira_issue", "create_jira_issue", "get_jira_issue", "search_jira_issues", "transition_jira_issue", "update_jira_issue"]);
    expect(jiraNames.some((n) => /approv|delete|remove|user|role|admin|bulk/.test(n))).toBe(false);
  });
});
