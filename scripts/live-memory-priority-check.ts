/**
 * Checks two things against a real ServiceNow instance, through the real gateway, as a real test person:
 *
 *   A. Priority. ServiceNow works an incident's priority out from impact and urgency and ignores a priority written
 *      directly. The gateway now sends a priority change as the impact and urgency that give it under the instance's
 *      own priority lookup. Checked: a direct PATCH of priority is ignored (the old behaviour), and the same change
 *      through the gateway is kept.
 *   B. Memory and deletion. A line an agent keeps from an incident is hidden once the incident is deleted (recall
 *      re-reads it), but before this change the incident's words stayed in the gateway's store. The deletion sweep
 *      reads ServiceNow's sys_audit_delete table and wipes them. Checked: the words are at rest before the sweep and
 *      gone after it, and the line resting on another record stays.
 *
 * Setup uses the admin login from the environment (SERVICENOW_INSTANCE_URL, host only, and SERVICENOW_ADMIN_PASSWORD):
 * it sets a fresh secret on the test OAuth client and a fresh password on the test person, both random and kept only
 * in this process, then signs the person in with the password grant. The gateway only ever sees the person's token.
 * The deletion feed reads sys_audit_delete with the admin login here; a deployment gives it a login that can read
 * that one table.
 *
 * Usage: tsx scripts/live-memory-priority-check.ts [--out <file>] [--person alice.okafor] [--write-check-path <path>]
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
import { composeServiceNow, makeCredential } from "../src/identity/types.js";
import { Logger } from "../src/log.js";
import { ServiceNowDeletionFeed, sweepDeletions } from "../src/memory/deletions.js";
import { RestServiceNowClient } from "../src/servicenow/rest.js";
import { ALLOWED_APPS, ISSUER, RESOURCE, signToken, testKeys } from "../test/helpers.js";

const { values } = parseArgs({ options: { out: { type: "string" }, person: { type: "string" }, "write-check-path": { type: "string" }, group: { type: "string" } } });
const base = new URL(process.env.SERVICENOW_INSTANCE_URL ?? "").origin;
const adminAuth = "Basic " + Buffer.from(`admin:${process.env.SERVICENOW_ADMIN_PASSWORD ?? ""}`).toString("base64");
const person = values.person ?? "alice.okafor";
const groupName = values.group ?? "service-desk-alpha";
const run = randomBytes(3).toString("hex");

interface Result { check: string; ok: boolean; detail: string }
const results: Result[] = [];
const record = (check: string, ok: boolean, detail: string) => { results.push({ check, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${check}: ${detail}`); };

/** Calls the Table API as admin, outside the gateway. */
async function admin(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const r = await fetch(base + path, { method, redirect: "manual", headers: { Authorization: adminAuth, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const t = await r.text();
  let json: any;
  try { json = JSON.parse(t); } catch { json = undefined; }
  return { status: r.status, json };
}
/** Calls the Table API with a bearer token, outside the gateway. */
async function direct(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const r = await fetch(base + path, { method, redirect: "manual", headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const t = await r.text();
  let json: any;
  try { json = JSON.parse(t); } catch { json = undefined; }
  return { status: r.status, json };
}
const one = async (table: string, query: string, fields: string) => (await admin("GET", `/api/now/table/${table}?sysparm_query=${encodeURIComponent(query)}&sysparm_fields=${fields}&sysparm_limit=1&sysparm_exclude_reference_link=true`)).json?.result?.[0];

// Setup: a fresh client secret and person password, then the person's own token.
const oauth = await one("oauth_entity", "name=Agent Access Gateway test client", "sys_id,client_id");
const user = await one("sys_user", `user_name=${person}`, "sys_id");
if (!oauth || !user) throw new Error("The test OAuth client or the test person is missing on this instance.");
const clientSecret = randomBytes(24).toString("base64url");
const password = `Aa1!${randomBytes(18).toString("base64url")}`;
await admin("PATCH", `/api/now/table/oauth_entity/${oauth.sys_id}`, { client_secret: clientSecret });
await admin("PATCH", `/api/now/table/sys_user/${user.sys_id}?sysparm_input_display_value=true`, { user_password: password, password_needs_reset: "false", locked_out: "false" });
const tr = await fetch(`${base}/oauth_token.do`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "password", client_id: oauth.client_id, client_secret: clientSecret, username: person, password }) });
const token = tr.status === 200 ? ((await tr.json()) as { access_token?: string }).access_token : undefined;
if (!token) throw new Error(`The person could not be signed in (token endpoint answered ${tr.status}).`);

// The gateway, real REST client, the person's own token, memory on.
const clock = new ManualClock(new Date().toISOString());
const keys = await testKeys();
const dir = mkdtempSync(join(tmpdir(), "aag-live2-"));
const sink = new FileAuditSink(join(dir, "audit.jsonl"));
const auditKey = randomBytes(32);
const logs: string[] = [];
const servicenow = composeServiceNow(
  new RestServiceNowClient({ baseUrl: base, historyTable: "sys_audit", ...(values["write-check-path"] ? { writeCheckPath: values["write-check-path"] } : {}) }),
  { async forSubject(subject) { if (subject !== person) throw new Error(`no token for ${subject}`); return makeCredential(subject, token, null); } },
);
const gateway = createGateway({
  issuer: ISSUER, resource: RESOURCE, allowedAgentApps: ALLOWED_APPS, keys: createLocalJWKSet(keys.jwks),
  auditSink: sink, auditKey, servicenow, logger: new Logger((l) => logs.push(l)), memory: {},
});
const { url } = await gateway.start(0);
let mcp: Client | undefined;
/** Calls one gateway tool as the person over HTTP with a signed pass, as an agent would. */
async function call(tool: string, args: Record<string, unknown> = {}) {
  if (!mcp) {
    const pass = await signToken(clock, { sub: person, expiresIn: 4 * 3600 });
    mcp = new Client({ name: "live-memory-priority", version: "0" });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${pass}` } } }));
  }
  const res = await mcp.callTool({ name: tool, arguments: args });
  const blocks = (res.content as Array<{ type: string; text?: string }>).filter((b) => b.type === "text").map((b) => b.text ?? "");
  const meta = JSON.parse(blocks[0] ?? "{}") as Record<string, unknown>;
  return { isError: res.isError === true, meta, data: blocks[1] ? unwrapUntrusted(blocks[1]) : undefined };
}
const created: string[] = [];

try {
  const group = await one("sys_user_group", `name=${groupName}`, "sys_id");
  const make = async (short: string, description: string) => {
    const r = await admin("POST", "/api/now/table/incident?sysparm_exclude_reference_link=true", { short_description: short, description, assignment_group: group.sys_id, impact: "3", urgency: "3", category: "hardware" });
    created.push(r.json.result.sys_id);
    return r.json.result as { sys_id: string; number: string; priority: string };
  };

  // A. Priority.
  const p = await make(`Live check ${run}: badge printer queue stalls`, "The badge printer queue stalls after twenty cards.");
  const directTry = await direct(token, "PATCH", `/api/now/table/incident/${p.sys_id}`, { priority: "2" });
  const afterDirect = await one("incident", `sys_id=${p.sys_id}`, "priority,impact,urgency");
  record("a priority written directly is ignored by ServiceNow (the old behaviour)", directTry.status === 200 && afterDirect.priority !== "2", `PATCH priority=2 answered ${directTry.status}; ServiceNow kept priority ${afterDirect.priority} (impact ${afterDirect.impact}, urgency ${afterDirect.urgency})`);
  const viaGateway: string[] = [];
  let allKept = true;
  for (const want of ["2", "3", "4"]) {
    const g = await call("update_incident", { number: p.number, fields: { priority: want } });
    const now = await one("incident", `sys_id=${p.sys_id}`, "priority,impact,urgency");
    const ok = !g.isError && g.meta.verdict === "allow" && now.priority === want;
    allKept &&= ok;
    viaGateway.push(`priority ${want}: ${g.isError ? `refused (${String(g.meta.rule ?? g.meta.message ?? "")})` : "done"}, instance holds ${now.priority} (impact ${now.impact}, urgency ${now.urgency})`);
  }
  record("a priority change through the gateway is kept", allKept, viaGateway.join("; "));

  // B. Memory and deletion.
  const kept = await make(`Live check ${run}: lobby kiosk screen dims at noon`, "The lobby kiosk screen dims every day at noon.");
  const doomed = await make(`Live check ${run}: quartzite turnstile rejects visitor badges`, `Quartzite turnstile rejects visitor badges after firmware 48213 (run ${run}).`);
  await call("get_incident", { number: kept.number });
  await call("get_incident", { number: doomed.number });
  const w = await call("remember", { note: `lobby-${run}`, lines: [`Quartzite turnstile rejects visitor badges after firmware 48213`, `Lobby kiosk screen dims every day at noon`] });
  const r0 = await call("recall", { note: `lobby-${run}` });
  const lines0 = ((r0.data as { notes?: Array<{ lines: string[] }> })?.notes?.[0]?.lines ?? []).length;
  record("an agent keeps a note with a line from each incident", w.meta.verdict === "allow" && lines0 === 2, `remember ${String(w.meta.verdict)}, recall shows ${lines0} lines`);

  const del = await admin("DELETE", `/api/now/table/incident/${doomed.sys_id}`);
  created.splice(created.indexOf(doomed.sys_id), 1);
  const r1 = await call("recall", { note: `lobby-${run}` });
  const lines1 = (r1.data as { notes?: Array<{ lines: string[] }> })?.notes?.[0]?.lines ?? [];
  const store = gateway.memory!.store;
  const before = JSON.stringify(await store.read());
  record("after the deletion, recall hides the line at once", del.status === 204 && lines1.length === 1 && lines1[0]!.startsWith("Lobby kiosk"), `DELETE answered ${del.status}; recall shows ${JSON.stringify(lines1)}`);
  record("before the sweep, the deleted incident's words are still at rest (the gap)", before.includes("48213") && before.includes(doomed.sys_id), `store holds "48213": ${before.includes("48213")}, holds the deleted sys_id: ${before.includes(doomed.sys_id)}`);

  const since = new Date(Date.now() - 10 * 60_000).toISOString().slice(0, 19).replace("T", " ");
  await store.update((s) => { s.deletionCursor = since; });
  const feed = new ServiceNowDeletionFeed({ baseUrl: base, authorization: async () => adminAuth, tables: ["incident"] });
  const sweep = await sweepDeletions(feed, store);
  const after = JSON.stringify(await store.read());
  const r2 = await call("recall", { note: `lobby-${run}` });
  const lines2 = (r2.data as { notes?: Array<{ lines: string[] }> })?.notes?.[0]?.lines ?? [];
  record("after the sweep, nothing of the deleted incident is left at rest", sweep.applied === 1 && !after.includes("48213") && !after.toLowerCase().includes("quartzite") && !after.includes(doomed.sys_id), `feed read ${sweep.read} deletions, applied ${sweep.applied}, wiped ${sweep.sourcesWiped} field copies, removed ${sweep.linesRemoved} line; "48213" at rest: ${after.includes("48213")}, sys_id at rest: ${after.includes(doomed.sys_id)}`);
  record("the line resting on the other incident stays", lines2.length === 1 && lines2[0]!.startsWith("Lobby kiosk") && after.includes(kept.sys_id), `recall shows ${JSON.stringify(lines2)}`);
  const settled = JSON.stringify(await store.read());
  const again = await sweepDeletions(feed, store);
  record("a second sweep changes nothing", again.applied === 0 && JSON.stringify(await store.read()) === settled, `read ${again.read} (the cursor is inclusive), applied ${again.applied}`);

  // The audit chain verifies and no token leaks.
  const lines = await sink.readAll();
  const chain = verifyChain(lines, undefined, auditKey);
  const text = lines.join("\n") + "\n" + logs.join("\n");
  record("the audit chain verifies and holds no token or password", chain.ok && !text.includes(token) && !text.includes(password) && !text.includes(clientSecret), `${lines.length} records, chain ${chain.ok ? "intact" : "broken"}`);
} catch (e) {
  record("live check ran to the end", false, e instanceof Error ? e.message : String(e));
} finally {
  await mcp?.close().catch(() => undefined);
  await gateway.stop();
  for (const id of created) await admin("DELETE", `/api/now/table/incident/${id}`).catch(() => undefined);
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed} of ${results.length} checks passed against ${new URL(base).host}.`);
if (values.out) writeFileSync(values.out, JSON.stringify({ instance: new URL(base).host, at: new Date().toISOString(), run, passed, total: results.length, results }, null, 2) + "\n");
process.exitCode = passed === results.length ? 0 : 1;
