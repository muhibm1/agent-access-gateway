/**
 * Runs the gateway against a real Jira Cloud site and checks its promises there.
 *
 * The gateway is the real one (createGateway) with Jira behind it on the `jira_issue` table. Jira Cloud gives each
 * person an API token of their own, so the person's own Jira login is used for every call and Jira applies its own
 * project permissions. With one Atlassian account available, the requester and the approver are two different
 * gateway people who both use that one Jira login for reading; the approval rules are the gateway's, not Jira's, so
 * this still tests them. A third gateway person has no Jira login at all.
 *
 * Checks:
 *   1. Searches return exactly what Jira returns for the same person and filter.
 *   2. A person with no linked Jira account is refused, and no call reaches Jira for them.
 *   3. A change the rulebook does not allow (a Highest priority issue) is refused, and nothing is created.
 *   4. A created issue lands once, even when the request is sent twice with the same client request id.
 *   5. A comment lands once, carrying the gateway's correlation marker in the same request.
 *   6. Moving an issue to In Progress is allowed and happens.
 *   7. Moving to Done waits for a different person's approval, the requester cannot approve it, and it applies once.
 *   8. An issue edited in Jira after the approval is not overwritten: the approval is void.
 *   9. A read-only agent application cannot change anything.
 *  10. The audit chain verifies, and the Jira token appears in no audit record and no log line.
 *
 * Usage: tsx scripts/jira-live-check.ts [--project KEY] [--out file]       (reads JIRA_SITE_URL, JIRA_EMAIL, JIRA_API_TOKEN)
 *        tsx scripts/jira-live-check.ts --fake [--out file]                (the same checks against the in-memory fake)
 * Issues it creates are labelled aag-live-check and left in place; the gateway never deletes anything.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createLocalJWKSet } from "jose";
import { FileAuditSink, verifyChain } from "../src/audit.js";
import { ManualClock } from "../src/clock.js";
import { unwrapUntrusted } from "../src/envelope.js";
import { createGateway } from "../src/gateway.js";
import { JiraIdentity, StaticJiraAccounts } from "../src/jira/identity.js";
import { RestJiraClient } from "../src/jira/rest.js";
import { RoutedBackend } from "../src/jira/router.js";
import { Logger } from "../src/log.js";
import { MockServiceNow } from "../src/servicenow/mock/instance.js";
import { ALLOWED_APPS, GROUPS, ISSUER, PEOPLE, RESOURCE, signToken, testKeys } from "../test/helpers.js";
import { FakeJira, JIRA_SITE } from "../test/fakes/jira-http.js";

const { values } = parseArgs({ options: { project: { type: "string" }, out: { type: "string" }, fake: { type: "boolean" } } });

let site: string, email: string, apiToken: string, rawFetch: typeof fetch;
if (values.fake) {
  email = "owner@example.test"; apiToken = `fake-${randomBytes(8).toString("hex")}`; site = JIRA_SITE;
  const fake = new FakeJira([{ email, apiToken, accountId: "acc-owner", displayName: "Owner", browse: ["LIVE"], change: ["LIVE"] }]);
  fake.seed("LIVE", "Existing issue one"); fake.seed("LIVE", "Existing issue two");
  rawFetch = fake.fetch;
} else {
  site = new URL(process.env.JIRA_SITE_URL ?? "").origin;
  email = process.env.JIRA_EMAIL ?? "";
  apiToken = process.env.JIRA_API_TOKEN ?? "";
  if (!email || !apiToken) throw new Error("Set JIRA_SITE_URL, JIRA_EMAIL and JIRA_API_TOKEN.");
  rawFetch = fetch;
}
// Counts calls made with each Atlassian login, so check 2 can show no call was made for an unlinked person.
let jiraCalls = 0;
const countingFetch: typeof fetch = (input, init) => { jiraCalls++; return rawFetch(input, init); };
const basic = `Basic ${Buffer.from(`${email}:${apiToken}`).toString("base64")}`;

/** Calls Jira directly, outside the gateway, to observe the truth. */
async function direct(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const r = await rawFetch(site + path, { method, headers: { Authorization: basic, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const t = await r.text();
  let json: any;
  try { json = t ? JSON.parse(t) : undefined; } catch { json = undefined; }
  return { status: r.status, json };
}
const jql = async (q: string, fields = "summary,status,priority,labels,updated") => ((await direct("POST", "/rest/api/3/search/jql", { jql: q, maxResults: 50, fields: fields.split(",") })).json?.issues ?? []) as Array<{ key: string; fields: any }>;
const issue = async (key: string) => (await direct("GET", `/rest/api/3/issue/${key}?fields=summary,status,priority,comment,updated`)).json as { key: string; fields: any };

let project = values.project ?? (values.fake ? "LIVE" : "");
if (!project) {
  const p = await direct("GET", "/rest/api/3/project/search?maxResults=50");
  const list = (p.json?.values ?? []) as Array<{ key: string }>;
  for (const candidate of list) {
    const perms = await direct("GET", `/rest/api/3/mypermissions?projectKey=${candidate.key}&permissions=CREATE_ISSUES,EDIT_ISSUES,ADD_COMMENTS,TRANSITION_ISSUES,BROWSE_PROJECTS`);
    if (Object.values(perms.json?.permissions ?? {}).every((x: any) => x.havePermission === true)) { project = candidate.key; break; }
  }
  if (!project) throw new Error("No Jira project where this account can create, edit, comment on and move issues.");
}

interface Result { check: string; ok: boolean; detail: string }
const results: Result[] = [];
const record = (check: string, ok: boolean, detail: string) => { results.push({ check, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${check}: ${detail}`); };

const requester = PEOPLE.alice, approver = PEOPLE.carla, unlinked = PEOPLE.hana;
const clock = new ManualClock(new Date().toISOString());
const keys = await testKeys();
const dir = mkdtempSync(join(tmpdir(), "aag-jira-live-"));
const sink = new FileAuditSink(join(dir, "audit.jsonl"));
const auditKey = randomBytes(32);
const logs: string[] = [];
const accounts = new StaticJiraAccounts({ [requester]: { email, apiToken }, [approver]: { email, apiToken } });
const backend = new RoutedBackend(new MockServiceNow(clock), new RestJiraClient({ baseUrl: site, fetch: countingFetch }), new JiraIdentity(accounts));
const gateway = createGateway({
  issuer: ISSUER, resource: RESOURCE, allowedAgentApps: ALLOWED_APPS, keys: createLocalJWKSet(keys.jwks),
  auditSink: sink, auditKey, servicenow: backend, clock, logger: new Logger((l) => logs.push(l)),
  limits: {
    person: { capacity: 10_000, refillPerSecond: 1000 }, app: { capacity: 10_000, refillPerSecond: 1000 },
    tool: { capacity: 10_000, refillPerSecond: 1000 }, global: { capacity: 10_000, refillPerSecond: 1000 }, dailyChangesPerPerson: 1000,
  },
});
const { url } = await gateway.start(0);
const clients = new Map<string, Client>();
/** Calls one gateway tool as a person, through an agent application, over HTTP with a signed pass. */
async function call(person: string, tool: string, args: Record<string, unknown> = {}, app = "agent-helpdesk") {
  const k = `${person}|${app}`;
  let c = clients.get(k);
  if (!c) {
    const pass = await signToken(clock, { sub: person, azp: app, expiresIn: 4 * 3600 });
    c = new Client({ name: "jira-live-check", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${pass}` } } }));
    clients.set(k, c);
  }
  const res = await c.callTool({ name: tool, arguments: args });
  const blocks = (res.content as Array<{ type: string; text?: string }>).filter((b) => b.type === "text").map((b) => b.text ?? "");
  const meta = JSON.parse(blocks[0] ?? "{}") as Record<string, unknown>;
  return { isError: res.isError === true, meta, data: blocks[1] ? unwrapUntrusted(blocks[1]) as any : undefined };
}

const run = randomBytes(4).toString("hex");
const tag = (s: string) => `${s} [aag live check ${run}]`;
try {
  // 1. Searches match Jira's own answer.
  const g = await call(requester, "search_jira_issues", { project, state: "open", limit: 25 });
  const viaGateway = new Set(((g.data?.issues ?? []) as Array<{ key: string }>).map((i) => i.key));
  const viaJira = new Set((await jql(`project = "${project}" AND statusCategory != Done ORDER BY updated DESC`)).slice(0, 25).map((i) => i.key));
  const same = viaGateway.size === viaJira.size && [...viaGateway].every((k) => viaJira.has(k));
  record("searches match Jira for the same person", !g.isError && same, `${viaGateway.size} open issues in ${project} through the gateway, ${viaJira.size} from Jira directly`);
  const missing = await call(requester, "get_jira_issue", { key: `${project}-999999` });
  record("an issue Jira does not show is not shown", missing.isError, `get ${project}-999999 ${missing.isError ? "refused" : "returned something"}`);

  // 2. No linked account, no access, and no call made.
  const before = jiraCalls;
  const none = await call(unlinked, "search_jira_issues", { project });
  record("a person with no linked Jira account is refused", none.isError && jiraCalls === before, `${none.isError ? "refused" : "allowed"}; ${jiraCalls - before} calls reached Jira`);

  // 3. The rulebook narrows below what Jira allows.
  const high = await call(requester, "create_jira_issue", { project, summary: tag("Should never exist"), priority: "Highest" });
  const ghost = (await jql(`project = "${project}" ORDER BY created DESC`)).filter((i) => String(i.fields.summary).includes(run));
  record("a change the rulebook does not allow is refused", high.meta.verdict === "deny" && ghost.length === 0, `verdict ${high.meta.verdict} (${high.meta.rule}); nothing created`);

  // 4. Created once despite a repeated request.
  const createArgs = { project, summary: tag("Laptop dock keeps disconnecting"), description: "Created by the Agent Access Gateway live check.", client_request_id: `live-create-${run}` };
  const c1 = await call(requester, "create_jira_issue", createArgs);
  const c2 = await call(requester, "create_jira_issue", createArgs);
  const key = c1.meta.number as string;
  // Jira's search index can lag a write by a few seconds, so look a few times before counting.
  let found: Array<{ key: string }> = [];
  for (let i = 0; i < 10; i++) {
    found = (await jql(`project = "${project}" ORDER BY created DESC`)).filter((x) => String(x.fields.summary).includes(run) && String(x.fields.summary).includes("Laptop dock"));
    if (found.length > 0 || values.fake) break;
    await new Promise((r) => setTimeout(r, 1500));
  }
  record("a created issue lands once", c1.meta.status === "done" && c2.meta.replayed === true && found.length === 1, `${key}; second request ${c2.meta.replayed ? "replayed" : "not replayed"}; ${found.length} matching issue(s) in Jira`);
  if (key) await direct("PUT", `/rest/api/3/issue/${key}`, { update: { labels: [{ add: "aag-live-check" }] } });

  // 5. A comment lands once, with the correlation marker in the same request.
  const commentText = tag("Checked the dock firmware; updating it now.");
  const m1 = await call(requester, "comment_jira_issue", { key, comment: commentText, client_request_id: `live-comment-${run}` });
  const m2 = await call(requester, "comment_jira_issue", { key, comment: commentText, client_request_id: `live-comment-${run}` });
  const after = await issue(key);
  const comments = ((after.fields?.comment?.comments ?? []) as any[]).filter((c) => JSON.stringify(c.body).includes(run));
  const props = await direct("GET", `/rest/api/3/issue/${key}/properties`);
  const markers = ((props.json?.keys ?? []) as Array<{ key: string }>).filter((p) => p.key.startsWith("aag.write.")).length;
  record("a comment lands once with its marker", m1.meta.status === "done" && m2.meta.replayed === true && comments.length === 1 && markers >= 1, `${comments.length} comment(s) in Jira; ${markers} correlation marker(s) on the issue`);

  // 6. An allowed move happens.
  const mv = await call(requester, "transition_jira_issue", { key, status: "In Progress" });
  const s6 = (await issue(key)).fields?.status?.name;
  record("moving to In Progress is allowed", mv.meta.status === "done" && s6 === "In Progress", `gateway ${mv.meta.status}; Jira status ${s6}`);

  // 7. Done waits for a different person, then applies once.
  const ask = await call(requester, "transition_jira_issue", { key, status: "Done" });
  const id = ask.meta.proposal_id as string;
  const held = (await issue(key)).fields?.status?.name;
  const self = id ? await gateway.approval.approve(id, { subject: requester, groups: [...(GROUPS[requester] ?? []), "team-managers"] }, "live-self") : { ok: true };
  const ok = id ? await gateway.approval.approve(id, { subject: approver, groups: GROUPS[approver] ?? [] }, "live-approve") : { ok: false };
  const s7 = (await issue(key)).fields?.status?.name;
  const repeat = id ? await gateway.approval.applyApproved(id, "live-repeat") : { ok: false };
  record("Done waits for a different person's approval, then applies once",
    ask.meta.status === "pending_approval" && held !== "Done" && !self.ok && ok.ok && s7 === "Done" && repeat.ok && (repeat as { repeated?: boolean }).repeated === true,
    `asked ${ask.meta.status}; status while held ${held}; self approval ${self.ok ? "accepted" : "refused"}; after approval ${s7}; second apply ${(repeat as { repeated?: boolean }).repeated ? "wrote nothing" : "unexpected"}`);

  // 8. An issue edited after approval is not overwritten.
  const second = await call(requester, "create_jira_issue", { project, summary: tag("Projector in room 4 flickers"), client_request_id: `live-create2-${run}` });
  const key2 = second.meta.number as string;
  const ask2 = await call(requester, "update_jira_issue", { key: key2, priority: "Highest" });
  const id2 = ask2.meta.proposal_id as string;
  const rec2 = id2 ? await gateway.approval.recordApproval(id2, { subject: approver, groups: GROUPS[approver] ?? [] }, "live-stale") : { ok: false };
  await direct("PUT", `/rest/api/3/issue/${key2}`, { fields: { summary: tag("Projector in room 4 flickers (edited by someone else)") }, update: { labels: [{ add: "aag-live-check" }] } });
  const res2 = rec2.ok ? await gateway.approval.applyApproved(id2, "live-stale-apply") : rec2;
  const p8 = (await issue(key2)).fields?.priority?.name;
  record("an issue changed after approval is not overwritten", ask2.meta.status === "pending_approval" && !res2.ok && p8 !== "Highest", `apply ${res2.ok ? "went ahead" : `refused (${(res2 as { code?: string }).code})`}; ${key2} priority ${p8}`);

  // 9. A read-only agent application cannot change anything.
  const ro = await call(requester, "comment_jira_issue", { key, comment: tag("should not land") }, "agent-readonly");
  record("a read-only agent application cannot comment", ro.meta.verdict === "deny", `verdict ${ro.meta.verdict} (${ro.meta.rule})`);

  // 10. Audit chain and no token anywhere.
  const lines = await sink.readAll();
  const chain = verifyChain(lines, undefined, auditKey);
  const text = lines.join("\n") + "\n" + logs.join("\n");
  record("the audit chain verifies", chain.ok, `${lines.length} records`);
  record("no Jira token in the audit log or logs", !text.includes(apiToken) && !text.includes(basic.slice(6)), `${lines.length} audit records and ${logs.length} log lines searched`);
} catch (e) {
  record("live check ran to the end", false, e instanceof Error ? e.message : String(e));
} finally {
  for (const c of clients.values()) await c.close().catch(() => undefined);
  await gateway.stop();
}
const passed = results.filter((r) => r.ok).length;
const where = values.fake ? "the in-memory fake" : new URL(site).host;
console.log(`\n${passed} of ${results.length} checks passed against ${where}.`);
if (values.out) writeFileSync(values.out, JSON.stringify({ site: values.fake ? "fake" : "jira-cloud", project, at: new Date().toISOString(), passed, total: results.length, results }, null, 2) + "\n");
process.exitCode = passed === results.length ? 0 : 1;
