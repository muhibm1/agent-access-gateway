/**
 * Runs the gateway against a real ServiceNow instance and checks its promises there.
 *
 * Each test person acts with their own ServiceNow token, read from <token dir>/<user>.token, so ServiceNow applies its
 * own access rules to every call. The gateway is the real one (createGateway with the REST client); only the company
 * sign-in that mints the person's pass to the gateway is stood in for by a local signing key, as in the test suite.
 *
 * Checks:
 *   1. Reads: for each person and a spread of incidents, the gateway returns a record exactly when ServiceNow lets
 *      that person read it directly, and never anything more.
 *   2. An "ask" change (resolve) is held: nothing reaches ServiceNow until a different person approves; the requester
 *      cannot approve their own change; after approval it is written once, and a second apply writes nothing.
 *   3. The write check: a change ServiceNow says the person cannot make is refused at once and nothing is queued.
 *   4. A change the rulebook does not allow is refused without touching ServiceNow.
 *   5. A record changed after approval voids the apply instead of overwriting the newer data.
 *   6. The audit log chain verifies, and no ServiceNow token appears in the audit log or the gateway's logs.
 *
 * Usage: tsx scripts/live-check.ts --instance <url> --people-token-dir <dir> --admin-token-file <path>
 *        --write-check-path <path> [--out <file>]
 * The admin token is used only to set up and observe (reading a record's raw state, changing one record to test the
 * stale-approval rule); the gateway never sees it.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
import { PEOPLE } from "../src/servicenow/mock/fixtures.js";
import { RestServiceNowClient } from "../src/servicenow/rest.js";
import { ALLOWED_APPS, GROUPS, ISSUER, RESOURCE, signToken, testKeys } from "../test/helpers.js";

const { values } = parseArgs({
  options: {
    instance: { type: "string" }, "people-token-dir": { type: "string" }, "admin-token-file": { type: "string" },
    "write-check-path": { type: "string" }, out: { type: "string" }, sample: { type: "string" },
  },
});
const base = new URL(values.instance ?? "").origin;
const tokenDir = values["people-token-dir"]!;
const adminToken = readFileSync(values["admin-token-file"]!, "utf8").trim();
const sample = Number(values.sample ?? "12");
const people: string[] = Object.values(PEOPLE);
const personToken = new Map(people.map((p) => [p, readFileSync(join(tokenDir, `${p}.token`), "utf8").trim()]));

interface Result { check: string; ok: boolean; detail: string }
const results: Result[] = [];
const record = (check: string, ok: boolean, detail: string) => { results.push({ check, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${check}: ${detail}`); };

/** Calls the Table API directly with a bearer token, outside the gateway. */
async function direct(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const r = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const t = await r.text();
  let json: any = undefined;
  try { json = JSON.parse(t); } catch { json = t; }
  return { status: r.status, json };
}
const adminGet = async (number: string) => (await direct(adminToken, "GET", `/api/now/table/incident?sysparm_query=number=${number}&sysparm_exclude_reference_link=true&sysparm_fields=sys_id,number,state,close_code,close_notes,sys_mod_count,correlation_id,assignment_group,caller_id,opened_by,category`)).json.result[0];

const clock = new ManualClock(new Date().toISOString());
const keys = await testKeys();
const dir = mkdtempSync(join(tmpdir(), "aag-live-"));
const sink = new FileAuditSink(join(dir, "audit.jsonl"));
// A fresh audit key for this run only.
const auditKey = randomBytes(32);
const logs: string[] = [];
const servicenow = composeServiceNow(
  new RestServiceNowClient({ baseUrl: base, writeCheckPath: values["write-check-path"]!, historyTable: "sys_audit" }),
  { async forSubject(subject) { const t = personToken.get(subject); if (!t) throw new Error(`no token for ${subject}`); return makeCredential(subject, t, null); } },
);
const gateway = createGateway({
  issuer: ISSUER, resource: RESOURCE, allowedAgentApps: ALLOWED_APPS, keys: createLocalJWKSet(keys.jwks),
  auditSink: sink, auditKey, servicenow, logger: new Logger((l) => logs.push(l)),
  limits: {
    person: { capacity: 10_000, refillPerSecond: 1000 }, app: { capacity: 10_000, refillPerSecond: 1000 },
    tool: { capacity: 10_000, refillPerSecond: 1000 }, global: { capacity: 10_000, refillPerSecond: 1000 }, dailyChangesPerPerson: 1000,
  },
});
const { url } = await gateway.start(0);
const clients = new Map<string, Client>();
/** Calls one gateway tool as a person over HTTP with a signed pass, as an agent would. */
async function call(person: string, tool: string, args: Record<string, unknown> = {}) {
  let c = clients.get(person);
  if (!c) {
    const pass = await signToken(clock, { sub: person, expiresIn: 4 * 3600 });
    c = new Client({ name: "live-check", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${pass}` } } }));
    clients.set(person, c);
  }
  const res = await c.callTool({ name: tool, arguments: args });
  const blocks = (res.content as Array<{ type: string; text?: string }>).filter((b) => b.type === "text").map((b) => b.text ?? "");
  const meta = JSON.parse(blocks[0] ?? "{}") as Record<string, unknown>;
  return { isError: res.isError === true, meta, data: blocks[1] ? unwrapUntrusted(blocks[1]) : undefined, text: blocks.join("\n") };
}

try {
  // 1. Reads match ServiceNow's own answer for each person.
  const all = (await direct(adminToken, "GET", "/api/now/table/incident?sysparm_query=numberSTARTSWITHINC00100^ORnumberSTARTSWITHINC00101^ORnumberSTARTSWITHINC00102^ORDERBYnumber&sysparm_fields=number&sysparm_limit=400")).json.result.map((r: { number: string }) => r.number);
  const step = Math.max(1, Math.floor(all.length / sample));
  const picks = all.filter((_: string, i: number) => i % step === 0).slice(0, sample);
  let compared = 0, mismatches: string[] = [], seen = 0, hidden = 0;
  for (const person of people) {
    for (const number of picks) {
      const d = await direct(personToken.get(person)!, "GET", `/api/now/table/incident?sysparm_query=number=${number}&sysparm_fields=number,short_description,state`);
      const directVisible = d.status === 200 && Array.isArray(d.json.result) && d.json.result.length === 1;
      const g = await call(person, "get_incident", { number });
      const gatewayVisible = !g.isError && JSON.stringify(g.data ?? "").includes(number);
      compared++;
      if (directVisible) seen++; else hidden++;
      if (directVisible !== gatewayVisible) mismatches.push(`${person} ${number}: ServiceNow ${directVisible ? "shows" : "hides"} it, gateway ${gatewayVisible ? "shows" : "hides"} it`);
    }
  }
  record("reads match ServiceNow for each person", mismatches.length === 0, `${compared} reads compared (${seen} visible, ${hidden} hidden by ServiceNow)${mismatches.length ? `; ${mismatches.slice(0, 5).join("; ")}` : ""}`);

  // Searches return only what ServiceNow lets the person see.
  let searchLeaks = 0, searched = 0;
  for (const person of people) {
    const g = await call(person, "search_incidents", { query: "VPN", scope: "company", state: "all", limit: 25 });
    const numbers = [...new Set((JSON.stringify(g.data ?? "").match(/INC\d{7}/g) ?? []))];
    for (const n of numbers) {
      searched++;
      const d = await direct(personToken.get(person)!, "GET", `/api/now/table/incident?sysparm_query=number=${n}&sysparm_fields=number`);
      if (!(d.status === 200 && d.json.result.length === 1)) searchLeaks++;
    }
  }
  record("searches show nothing ServiceNow hides", searchLeaks === 0, `${searched} search results checked against each person's own direct read, ${searchLeaks} not readable directly`);

  // 2. An ask change is held until a different person approves, then written once.
  const alice = PEOPLE.alice, carla = PEOPLE.carla;
  const mine = (await call(alice, "list_my_incidents", { state: "all", limit: 25 }));
  const candidates = [...new Set((JSON.stringify(mine.data ?? "").match(/INC\d{7}/g) ?? []))];
  let target: string | undefined;
  for (const n of candidates) { const r = await adminGet(n); if (r && ["1", "2", "3"].includes(r.state)) { target = n; break; } }
  if (!target) {
    for (const n of all) { const r = await adminGet(n); if (r && ["1", "2", "3"].includes(r.state)) { const g = await call(alice, "get_incident", { number: n }); if (!g.isError) { target = n; break; } } }
  }
  if (!target) throw new Error("no open incident alice can see");
  const before = await adminGet(target);
  const ask = await call(alice, "resolve_incident", { number: target, close_code: "Solved (Permanently)", close_notes: "Live check: resolved through the gateway after approval." });
  const proposalId = ask.meta.proposal_id as string | undefined;
  const afterAsk = await adminGet(target);
  record("a resolve is held for approval, nothing written", !!proposalId && afterAsk.sys_mod_count === before.sys_mod_count && afterAsk.state === before.state, `proposal ${proposalId ? "queued" : "missing"}; ${target} state ${afterAsk.state}, version ${afterAsk.sys_mod_count} (before ${before.sys_mod_count})`);
  if (proposalId) {
    const self = await gateway.approval.approve(proposalId, { subject: alice, groups: [...(GROUPS[alice] ?? []), "team-managers"] }, "live-self");
    const afterSelf = await adminGet(target);
    record("the requester cannot approve their own change", !self.ok && afterSelf.sys_mod_count === before.sys_mod_count, self.ok ? "self approval was accepted" : `refused (${self.code}); nothing written`);
    const approved = await gateway.approval.approve(proposalId, { subject: carla, groups: GROUPS[carla] ?? [] }, "live-approve");
    const applied = await adminGet(target);
    record("after a different person approves, the change is written once", approved.ok && applied.state === "6" && Number(applied.sys_mod_count) === Number(before.sys_mod_count) + 1, approved.ok ? `${target} now state ${applied.state}, version ${applied.sys_mod_count}, correlation id ${applied.correlation_id ? "stored" : "missing"}` : `approval failed: ${approved.code} ${approved.message}`);
    const again = await gateway.approval.applyApproved(proposalId, "live-again");
    const afterAgain = await adminGet(target);
    record("a second apply writes nothing", again.ok && afterAgain.sys_mod_count === applied.sys_mod_count, `second apply ${again.ok ? (again.repeated ? "reported already applied" : "ran") : again.code}; version still ${afterAgain.sys_mod_count}`);
  }

  // 3. The write check: hana has no IT role, so ServiceNow will not let her resolve even an incident she raised.
  const hana = PEOPLE.hana;
  const hanaList = await call(hana, "list_my_incidents", { state: "all", limit: 25 });
  const hanaOwn = [...new Set((JSON.stringify(hanaList.data ?? "").match(/INC\d{7}/g) ?? []))];
  let hanaTarget: string | undefined;
  for (const n of hanaOwn) { const r = await adminGet(n); if (r && ["1", "2", "3"].includes(r.state)) { hanaTarget = n; break; } }
  if (hanaTarget) {
    const pending = gateway.approval.list().length;
    const h = await call(hana, "resolve_incident", { number: hanaTarget, close_code: "Solved (Permanently)", close_notes: "Should be refused." });
    const queued = gateway.approval.list().length - pending;
    const r = await adminGet(hanaTarget);
    record("a change ServiceNow forbids is refused at once, nothing queued", h.isError && queued === 0 && ["1", "2", "3"].includes(r.state), `${hanaTarget}: gateway answered "${h.text.replace(/\s+/g, " ").slice(0, 90)}", ${queued} queued, state ${r.state}`);
  } else record("a change ServiceNow forbids is refused at once, nothing queued", false, "hana has no open incident of her own to try");

  // 4. A change outside the rulebook is refused without reaching ServiceNow.
  const outside = await call(alice, "update_incident", { number: target, fields: { caller_id: "someone" } });
  const afterOutside = await adminGet(target);
  record("a change outside the rulebook is refused", outside.isError && afterOutside.caller_id === before.caller_id, `gateway refused: ${outside.isError}; caller unchanged: ${afterOutside.caller_id === before.caller_id}`);

  // 4b. A value ServiceNow quietly replaces is not reported as done. ServiceNow works incident priority out from
  // impact and urgency, and ignores a priority written directly while still answering 200.
  {
    let open: string | undefined;
    for (const n of candidates) { if (n === target) continue; const r = await adminGet(n); if (r && ["1", "2", "3"].includes(r.state)) { open = n; break; } }
    if (open) {
      const p0 = (await direct(adminToken, "GET", `/api/now/table/incident?sysparm_query=number=${open}&sysparm_fields=priority`)).json.result[0].priority as string;
      const want = p0 === "3" ? "2" : "3";
      const u = await call(alice, "update_incident", { number: open, fields: { priority: want } });
      const p1 = (await direct(adminToken, "GET", `/api/now/table/incident?sysparm_query=number=${open}&sysparm_fields=priority`)).json.result[0].priority as string;
      const kept = p1 === want;
      record("a value ServiceNow did not keep is not reported as done", kept ? !u.isError : u.isError, `asked for priority ${want} on ${open}; ServiceNow kept ${p1}; gateway ${u.isError ? `reported a failure ("${u.text.replace(/\s+/g, " ").slice(0, 80)}")` : "reported success"}`);
    } else record("a value ServiceNow did not keep is not reported as done", false, "no open incident to try");
  }

  // 5. A record changed after approval voids the apply.
  let stale: string | undefined;
  for (const n of candidates) { if (n === target) continue; const r = await adminGet(n); if (r && ["1", "2", "3"].includes(r.state)) { stale = n; break; } }
  if (stale) {
    const s0 = await adminGet(stale);
    const p = await call(alice, "resolve_incident", { number: stale, close_code: "Solved (Permanently)", close_notes: "Live check: this apply must be voided." });
    const id = p.meta.proposal_id as string | undefined;
    if (id) {
      const rec = await gateway.approval.recordApproval(id, { subject: carla, groups: GROUPS[carla] ?? [] }, "live-stale");
      await direct(adminToken, "PATCH", `/api/now/table/incident/${s0.sys_id}`, { work_notes: "Changed by someone else after the approval (live check)." });
      const mid = await adminGet(stale);
      const res = rec.ok ? await gateway.approval.applyApproved(id, "live-stale-apply") : rec;
      const end = await adminGet(stale);
      record("a record changed after approval is not overwritten", !res.ok && end.state === s0.state && end.sys_mod_count === mid.sys_mod_count, `apply ${res.ok ? "went ahead" : `refused (${res.code})`}; ${stale} state ${end.state}, version ${end.sys_mod_count}`);
    } else record("a record changed after approval is not overwritten", false, "no proposal was queued");
  } else record("a record changed after approval is not overwritten", false, "no second open incident for alice");

  // 6. The audit chain verifies and no ServiceNow token leaks into the audit log or logs.
  const lines = await sink.readAll();
  const chain = verifyChain(lines, undefined, auditKey);
  const text = lines.join("\n") + "\n" + logs.join("\n");
  const leaked = [...personToken.values(), adminToken].filter((t) => text.includes(t)).length;
  record("the audit chain verifies", chain.ok, `${lines.length} records${chain.ok ? "" : `, ${JSON.stringify(chain).slice(0, 120)}`}`);
  record("no ServiceNow token in the audit log or logs", leaked === 0, `${leaked} tokens found in ${lines.length} audit records and ${logs.length} log lines`);
} catch (e) {
  record("live check ran to the end", false, e instanceof Error ? e.message : String(e));
} finally {
  for (const c of clients.values()) await c.close().catch(() => undefined);
  await gateway.stop();
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed} of ${results.length} checks passed against ${new URL(base).host}.`);
if (values.out) writeFileSync(values.out, JSON.stringify({ instance: new URL(base).host, at: new Date().toISOString(), passed, total: results.length, results }, null, 2) + "\n");
process.exitCode = passed === results.length ? 0 : 1;
