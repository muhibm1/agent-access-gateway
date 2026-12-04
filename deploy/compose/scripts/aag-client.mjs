// A small scripted client for the local stack and the kind cluster. It signs an invented person in through
// Keycloak's real login page (authorization code flow with PKCE, the way an agent application would), then
// calls the gateway's MCP endpoint with that person's token. It prints claims, never a token (raw-token aside).
//
//   node aag-client.mjs token <person>                       the claims of a fresh token
//   node aag-client.mjs call <person> <tool> ['{"json":1}']  one tool call through the gateway
//   node aag-client.mjs exchange <person>                    RFC 8693 token exchange at Keycloak, as the gateway would
//   node aag-client.mjs prove [expected-visibility.json]     the whole compose proof, as JSON
//   node aag-client.mjs approver-list <person>               proposal ids that person sees on the approval page
//   node aag-client.mjs prove-approval                       ask, approve on the approval page as a second person, apply
//   node aag-client.mjs drill-call <person> <tool> ['{}']    like call, but prints one short JSON line (for drills)
//   node aag-client.mjs call-stdin <tool> ['{}'] [gateway-url]   one call with a token read from standard input (drills)
//   node aag-client.mjs raw-token <person> [app]             prints a token, for the drill runner only (never recorded)
//
// Settings: AAG_KEYCLOAK (realm URL), AAG_GATEWAY (gateway base URL), AAG_GATEWAY_CLIENT_SECRET_FILE (only for
// "exchange"), AAG_AGENT_APP (default agent-helpdesk). The passwords below are fake test values from the
// invented realm in deploy/compose/keycloak/aag-realm.json.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const KC = process.env.AAG_KEYCLOAK ?? "https://keycloak:8443/realms/aag";
const GW_OVERRIDE = { url: process.env.AAG_GATEWAY ?? "http://gateway:8787" };
const GW = GW_OVERRIDE.url;
const APP = process.env.AAG_AGENT_APP ?? "agent-helpdesk";
const REDIRECT = "http://127.0.0.1:8976/callback";
const PEOPLE = ["alice.okafor", "ben.lindqvist", "carla.mendes", "dmitri.volkov", "tomas.brandt", "hana.petrova"];
const FAKE_PASSWORD = (p) => `fake-test-password-${p.split(".")[0]}`;

const b64url = (b) => Buffer.from(b).toString("base64url");
const claimsOf = (jwt) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
const summary = (c) => ({ iss: c.iss, sub: c.sub, aud: c.aud, azp: c.azp, scope: c.scope, groups: c.groups, lifetime_s: c.exp - c.iat });

/** Joins Set-Cookie answers into one Cookie header, keeping the latest value of each name. */
function cookieJar() {
  const jar = new Map();
  return {
    take(res) { for (const c of res.headers.getSetCookie()) { const [pair] = c.split(";"); const i = pair.indexOf("="); jar.set(pair.slice(0, i), pair.slice(i + 1)); } },
    header() { return [...jar].map(([k, v]) => `${k}=${v}`).join("; "); },
  };
}

/** Signs a person in through Keycloak's login form with the authorization code flow and PKCE; returns the access token. */
export async function login(person, app = APP) {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(12));
  const auth = new URL(`${KC}/protocol/openid-connect/auth`);
  for (const [k, v] of Object.entries({ client_id: app, response_type: "code", redirect_uri: REDIRECT, state, code_challenge: challenge, code_challenge_method: "S256" })) auth.searchParams.set(k, v);
  const jar = cookieJar();
  const page = await fetch(auth, { redirect: "manual" });
  jar.take(page);
  const html = await page.text();
  const m = /<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/.exec(html);
  if (!m) throw new Error(`no login form (status ${page.status})`);
  const action = m[1].replaceAll("&amp;", "&");
  const form = new URLSearchParams({ username: person, password: FAKE_PASSWORD(person), credentialId: "" });
  const posted = await fetch(action, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: jar.header() }, body: form });
  const loc = posted.headers.get("location");
  if (posted.status !== 302 || !loc) throw new Error(`sign-in for ${person} did not redirect (status ${posted.status})`);
  const back = new URL(loc);
  if (back.searchParams.get("state") !== state) throw new Error("state mismatch");
  const code = back.searchParams.get("code");
  if (!code) throw new Error(`no code: ${back.searchParams.get("error")}`);
  const tok = await fetch(`${KC}/protocol/openid-connect/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: app, code_verifier: verifier }),
  });
  const j = await tok.json();
  if (!j.access_token) throw new Error(`token endpoint said ${tok.status} ${j.error ?? ""}`);
  return j.access_token;
}

/** Exchanges a person's token for a servicenow one, using the gateway's own client login, exactly as the gateway does. */
export async function exchange(subjectToken, audience = "servicenow") {
  const secret = readFileSync(process.env.AAG_GATEWAY_CLIENT_SECRET_FILE ?? "/run/secrets/aag/gateway-client-secret", "utf8").trim();
  const res = await fetch(`${KC}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${Buffer.from(`agent-access-gateway:${secret}`).toString("base64")}` },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", subject_token: subjectToken, subject_token_type: "urn:ietf:params:oauth:token-type:access_token", requested_token_type: "urn:ietf:params:oauth:token-type:access_token", audience }),
  });
  const j = await res.json();
  return { status: res.status, ...(j.access_token ? { claims: summary(claimsOf(j.access_token)), issued_token_type: j.issued_token_type } : { error: j.error, error_description: j.error_description }) };
}

/** Reads the JSON back out of the gateway's untrusted-data envelope. */
function unwrap(text) {
  const m = /<<<UNTRUSTED_DATA_BEGIN ([0-9a-f]{16})>>>\n([\s\S]*)\n<<<UNTRUSTED_DATA_END \1>>>/.exec(text ?? "");
  return m ? JSON.parse(m[2]) : undefined;
}

/** Calls one MCP tool through the gateway with a bearer token (or none). */
export async function call(token, tool, args = {}) {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const t0 = Date.now();
  let res;
  try {
    res = await fetch(`${GW_OVERRIDE.url}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }), signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    return { status: 0, error: `${e.name}: ${e.cause?.code ?? e.message}`, ms: Date.now() - t0 };
  }
  const text = await res.text();
  const out = { status: res.status, ms: Date.now() - t0 };
  if (res.status !== 200) return { ...out, body: text.slice(0, 300), www_authenticate: res.headers.get("www-authenticate") ?? undefined };
  const parsed = JSON.parse(text);
  // A JSON-RPC error means the tool did not run at all.
  if (parsed.error) return { ...out, isError: true, rpc_error: { code: parsed.error.code, message: String(parsed.error.message ?? "").slice(0, 200) } };
  const result = parsed.result ?? {};
  const blocks = (result.content ?? []).map((b) => b.text);
  let meta = {};
  try { meta = JSON.parse(blocks[0] ?? "{}"); } catch { meta = { text: blocks[0] }; }
  return { ...out, isError: result.isError === true, meta, data: unwrap(blocks[1]) };
}

const numbers = (r) => (r.data?.incidents ?? []).map((i) => i.number).sort();

const APPROVER = process.env.AAG_APPROVER ?? "http://approver:8788";
// Where agents ask for changes: the gateway (the page process serves only the page).
const APPROVER_MCP = process.env.AAG_APPROVER_MCP ?? process.env.AAG_GATEWAY ?? "http://gateway:8787";

/** Signs a person in to the approval page through Keycloak, as a browser would; returns a small page client. */
async function approverSession(person) {
  const jar = cookieJar();
  const start = await fetch(`${APPROVER}/login?return=/proposals`, { redirect: "manual" });
  jar.take(start);
  const toKc = start.headers.get("location");
  if ((start.status !== 302 && start.status !== 303) || !toKc) throw new Error(`approval page /login answered ${start.status}`);
  const kcJar = cookieJar();
  const page = await fetch(toKc, { redirect: "manual" });
  kcJar.take(page);
  const m = /<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/.exec(await page.text());
  if (!m) throw new Error(`no Keycloak login form (status ${page.status})`);
  const posted = await fetch(m[1].replaceAll("&amp;", "&"), { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: kcJar.header() }, body: new URLSearchParams({ username: person, password: FAKE_PASSWORD(person), credentialId: "" }) });
  const back = new URL(posted.headers.get("location") ?? "about:blank");
  // The registered redirect is the page's public https address; this client reaches the same listener directly.
  const cb = await fetch(`${APPROVER}${back.pathname}${back.search}`, { redirect: "manual", headers: { Cookie: jar.header() } });
  jar.take(cb);
  const cbText = cb.status === 200 ? await cb.text() : "";
  if (cb.status !== 302 && cb.status !== 303 && !(cb.status === 200 && cbText.includes("Signed in"))) throw new Error(`approval page callback answered ${cb.status}: ${(await cb.text()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 160)}`);
  return {
    async get(path) { const r = await fetch(`${APPROVER}${path}`, { redirect: "manual", headers: { Cookie: jar.header() } }); return { status: r.status, html: await r.text() }; },
    async post(path, form) { const r = await fetch(`${APPROVER}${path}`, { method: "POST", redirect: "manual", headers: { Cookie: jar.header(), "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) }); return { status: r.status, html: await r.text() }; },
  };
}

const text = (html) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);

/** The approval proof: a change asked for through the gateway, seen and approved by a second person on the page, then applied on retry. */
async function proveApproval() {
  const out = { at: new Date().toISOString(), approver_page: APPROVER, mcp: APPROVER_MCP, checks: [] };
  const check = (name, pass, detail) => { out.checks.push({ name, pass: Boolean(pass), ...(detail ? { detail } : {}) }); };
  const viaApprover = async (tok, tool, args) => { const saved = GW_OVERRIDE.url; GW_OVERRIDE.url = APPROVER_MCP; try { return await call(tok, tool, args); } finally { GW_OVERRIDE.url = saved; } };
  const alice = await login("alice.okafor");
  const team = await viaApprover(alice, "search_incidents", { scope: "team", state: "open" });
  const number = numbers(team)[0];
  const args = { number, close_code: "Solved (Permanently)", close_notes: `Approval proof (invented), ${new Date().toISOString()}.` };
  const asked = await viaApprover(alice, "resolve_incident", args);
  const id = asked.meta?.proposal_id;
  check(`alice asks to resolve ${number}: held for approval`, asked.meta?.status === "pending_approval" && id, { meta: asked.meta });
  const self = await approverSession("alice.okafor");
  const selfView = await self.get(`/proposals/${id}`);
  check("alice cannot approve her own change (she is not an approver, and it is hers)", selfView.status === 404 || !selfView.html.includes("/approve"), { status: selfView.status, page: text(selfView.html) });
  const ben = await approverSession("ben.lindqvist");
  const benView = await ben.get(`/proposals/${id}`);
  check("ben (no approver group) cannot see it", benView.status === 404, { status: benView.status });
  const carla = await approverSession("carla.mendes");
  const list = await carla.get("/proposals");
  check("carla (team manager) sees it in her list", list.status === 200 && list.html.includes(id), { status: list.status });
  const detail = await carla.get(`/proposals/${id}`);
  const csrf = /name="csrf" value="([^"]+)"/.exec(detail.html)?.[1];
  const hash = /name="hash" value="([^"]+)"/.exec(detail.html)?.[1];
  const noCsrf = await carla.post(`/proposals/${id}/approve`, { hash: hash ?? "" });
  check("an approval without the page's form token is refused", noCsrf.status === 403, { status: noCsrf.status });
  const approved = await carla.post(`/proposals/${id}/approve`, { csrf: csrf ?? "", hash: hash ?? "" });
  check("carla approves it on the page", approved.status === 200, { status: approved.status, page: text(approved.html) });
  const applied = await viaApprover(alice, "resolve_incident", args);
  check("alice's retry applies the approved change, as alice, once", applied.meta?.status === "done" && applied.meta?.approver === "carla.mendes", { meta: applied.meta });
  const again = await viaApprover(alice, "resolve_incident", args);
  check("a further retry changes nothing", again.meta?.already_applied === true || again.meta?.status !== "done" || again.isError, { meta: again.meta });
  const after = await viaApprover(alice, "get_incident", { number });
  check(`${number} is now resolved (state 6)`, after.data?.incident?.state === "6", { state: after.data?.incident?.state });
  out.passed = out.checks.filter((c) => c.pass).length;
  out.failed = out.checks.filter((c) => !c.pass).length;
  return out;
}

/** The whole compose proof: six people signed in for real, each one's results, cross checks and token exchange. */
async function prove(expectedPath) {
  const expected = expectedPath ? JSON.parse(readFileSync(expectedPath, "utf8")) : undefined;
  const out = { at: new Date().toISOString(), keycloak: KC, gateway: GW, agent_app: APP, people: {}, checks: [] };
  const check = (name, pass, detail) => { out.checks.push({ name, pass: Boolean(pass), ...(detail ? { detail } : {}) }); };
  const tokens = {};
  for (const p of PEOPLE) {
    tokens[p] = await login(p);
    const who = await call(tokens[p], "whoami");
    const team = await call(tokens[p], "search_incidents", { scope: "team", limit: 25 });
    const company = await call(tokens[p], "search_incidents", { scope: "company", limit: 25 });
    const mine = await call(tokens[p], "list_my_incidents", { limit: 25 });
    out.people[p] = {
      token: summary(claimsOf(tokens[p])),
      whoami: who.data ?? who.meta,
      team: { status: team.status, isError: team.isError, numbers: numbers(team), meta: team.meta },
      company: { status: company.status, isError: company.isError, count: numbers(company).length, fields: [...new Set((company.data?.incidents ?? []).flatMap((i) => Object.keys(i)))].sort() },
      mine: { status: mine.status, numbers: numbers(mine) },
    };
    check(`${p}: token subject is the person`, claimsOf(tokens[p]).sub === p);
    check(`${p}: whoami names the person`, JSON.stringify(who).includes(p));
    if (expected) {
      const allowed = new Set(expected[p].visible);
      const seen = [...numbers(team), ...numbers(company), ...numbers(mine)];
      const leaked = seen.filter((n) => !allowed.has(n));
      check(`${p}: every incident returned is one the mock shows them directly`, leaked.length === 0, { returned: new Set(seen).size, leaked });
    }
  }
  const a = out.people["alice.okafor"].team.numbers;
  const b = out.people["ben.lindqvist"].team.numbers;
  check("alice and ben (different teams) see different team incidents", a.length > 0 && b.length > 0 && a.every((n) => !b.includes(n)), { alice: a.length, ben: b.length, overlap: a.filter((n) => b.includes(n)) });
  if (expected) {
    // A confidential incident the security team (dmitri) can see and alice cannot, by the mock's own rules.
    const hidden = expected["dmitri.volkov"].visible.find((n) => !expected["alice.okafor"].visible.includes(n));
    const aliceTry = await call(tokens["alice.okafor"], "get_incident", { number: hidden });
    check(`alice cannot read ${hidden}, a confidential incident only another team can see`, aliceTry.isError === true || aliceTry.status !== 200, { status: aliceTry.status, meta: aliceTry.meta });
    const dmitriTry = await call(tokens["dmitri.volkov"], "get_incident", { number: hidden });
    check(`dmitri can read ${hidden}`, dmitriTry.status === 200 && dmitriTry.isError === false && dmitriTry.data?.incident?.number === hidden, { status: dmitriTry.status, meta: dmitriTry.meta });
  }
  const tomasMine = out.people["tomas.brandt"].team.numbers[0] ?? out.people["tomas.brandt"].mine.numbers[0];
  if (tomasMine) {
    const t = await call(tokens["tomas.brandt"], "get_incident", { number: tomasMine });
    const f = Object.keys(t.data?.incident ?? {});
    check("the contractor gets no contact fields", t.status === 200 && !f.includes("caller_email") && !f.includes("caller_phone"), { number: tomasMine, fields: f.sort() });
  }
  const newTicket = { short_description: "Compose proof: printer offline (invented)", description: "Invented ticket made by the compose proof.", category: "hardware", urgency: "3", impact: "3" };
  const aliceWrite = await call(tokens["alice.okafor"], "create_incident", { ...newTicket, client_request_id: `compose-proof-a-${Date.now()}` });
  check("a help desk analyst can create an incident within the rulebook (written with her own exchanged token)", aliceWrite.status === 200 && aliceWrite.isError === false, { meta: aliceWrite.meta });
  const hanaWrite = await call(tokens["hana.petrova"], "create_incident", { ...newTicket, client_request_id: `compose-proof-h-${Date.now()}` });
  check("an ordinary employee without the itil role is refused by ServiceNow itself: her own permissions apply", hanaWrite.status === 200 && hanaWrite.isError === true && hanaWrite.meta?.downstream_status === 403, { meta: hanaWrite.meta });
  const resolve = await call(tokens["alice.okafor"], "resolve_incident", { number: a[0], close_code: "Solved (Permanently)", close_notes: "Compose proof (invented)." });
  check("resolving needs a second person's approval (ask)", resolve.status === 200 && JSON.stringify(resolve.meta).includes("approval"), { meta: resolve.meta });
  const none = await call(undefined, "whoami");
  check("no token: 401 with resource metadata", none.status === 401 && (none.www_authenticate ?? "").includes("resource_metadata"), { status: none.status, www_authenticate: none.www_authenticate });
  const parts = tokens["alice.okafor"].split(".");
  const forgedClaims = { ...claimsOf(tokens["alice.okafor"]), sub: "carla.mendes" };
  const forged = `${parts[0]}.${b64url(JSON.stringify(forgedClaims))}.${parts[2]}`;
  const f = await call(forged, "whoami");
  check("a token edited to name someone else is refused", f.status === 401, { status: f.status, body: f.body });
  const ro = await login("alice.okafor", "agent-readonly");
  const roWrite = await call(ro, "add_work_note", { number: a[0], note: "Compose proof (invented)." });
  check("the read-only agent application cannot write (scope or rulebook)", roWrite.status === 403 || roWrite.isError === true, { status: roWrite.status, body: roWrite.body, meta: roWrite.meta });
  out.exchange = {};
  for (const p of ["alice.okafor", "ben.lindqvist"]) {
    out.exchange[p] = await exchange(tokens[p]);
    check(`token exchange at Keycloak for ${p}: same person, audience servicenow`, out.exchange[p].status === 200 && out.exchange[p].claims.sub === p && [].concat(out.exchange[p].claims.aud).includes("servicenow"), out.exchange[p]);
  }
  out.exchange.wrong_audience = await exchange(tokens["alice.okafor"], "agent-helpdesk");
  check("token exchange to an audience the gateway is not allowed is refused", out.exchange.wrong_audience.status >= 400, out.exchange.wrong_audience);
  out.passed = out.checks.filter((c) => c.pass).length;
  out.failed = out.checks.filter((c) => !c.pass).length;
  return out;
}

const [cmd, person, tool, args] = process.argv.slice(2);
try {
  if (cmd === "token") console.log(JSON.stringify(summary(claimsOf(await login(person))), null, 2));
  else if (cmd === "call") console.log(JSON.stringify(await call(await login(person), tool, args ? JSON.parse(args) : {}), null, 2));
  else if (cmd === "drill-call") {
    let r;
    try { r = await call(await login(person), tool, args ? JSON.parse(args) : {}); } catch (e) { r = { status: -1, error: `sign-in failed: ${e.message}` }; }
    console.log(JSON.stringify({ status: r.status, isError: r.isError, meta: r.meta, error: r.error, body: r.body, count: r.data?.incidents?.length }));
  } else if (cmd === "call-stdin") {
    // For the drills: the token arrives on standard input (never on the command line); person = tool here.
    const tok = readFileSync(0, "utf8").trim();
    if (args) GW_OVERRIDE.url = args;
    const r = await call(tok, person, tool ? JSON.parse(tool) : {});
    console.log(JSON.stringify({ status: r.status, isError: r.isError, meta: r.meta, error: r.error, body: r.body, count: r.data?.incidents?.length }));
  } else if (cmd === "raw-token") {
    // For the failure drills only: hands a fresh token to the drill runner through a pipe, which keeps it in memory.
    process.stdout.write(await login(person, tool ?? APP));
  } else if (cmd === "exchange") console.log(JSON.stringify(await exchange(await login(person)), null, 2));
  else if (cmd === "approver-list") {
    // The proposal ids a person sees on the approval page, for the drills.
    const s = await approverSession(person);
    const page = await s.get("/proposals");
    console.log(JSON.stringify({ status: page.status, proposals: [...new Set(page.html.match(/prp_[0-9a-f]+/g) ?? [])] }));
  }
  else if (cmd === "prove-approval") { const r = await proveApproval(); console.log(JSON.stringify(r, null, 2)); process.exitCode = r.failed ? 1 : 0; }
  else if (cmd === "prove") { const r = await prove(person); console.log(JSON.stringify(r, null, 2)); process.exitCode = r.failed ? 1 : 0; }
  else { console.error("usage: token|call|exchange|prove|drill-call ..."); process.exitCode = 2; }
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exitCode = 1;
}
