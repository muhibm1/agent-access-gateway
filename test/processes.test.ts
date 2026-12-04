import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FileAuditSink, readRecords, verifySink } from "../src/audit.js";
import { ManualClock } from "../src/clock.js";
import { MockServiceNow } from "../src/servicenow/mock/instance.js";
import { APPROVER_CLIENT, Browser, csrfOf, hashOf } from "./approver-harness.js";
import { FakeOidcProvider } from "./fakes/oidc-provider.js";
import { FakeServiceNowHttp } from "./fakes/servicenow-http.js";
import { ALL_PEOPLE, ALLOWED_APPS, GROUPS, ISSUER, PEOPLE, RESOURCE, signToken, START, testKeys, toolCallBody } from "./helpers.js";
import { freshDatabase, type TestDatabase } from "./pg.js";

const { alice, carla } = PEOPLE;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENTRY = fileURLToPath(new URL("./fakes/process-entry.ts", import.meta.url));

/** One running gateway process. */
interface Proc { child: ChildProcess; url: string; stderr: string[] }

/** Finds a free local port for the approval page, whose public address must be known before it starts. */
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

/** Starts a gateway process in the given role and waits for it to say it is listening. */
async function startProcess(role: "mcp" | "approver", env: Record<string, string>): Promise<Proc> {
  const child = spawn(process.execPath, ["--import", "tsx", ENTRY, role], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const stderr: string[] = [];
  child.stderr!.on("data", (d: Buffer) => stderr.push(d.toString()));
  const url = await new Promise<string>((resolve, reject) => {
    const lines = createInterface({ input: child.stdout! });
    lines.on("line", (l) => { try { const m = JSON.parse(l) as { url?: string }; if (m.url) resolve(m.url); } catch { /* not the ready line */ } });
    child.on("exit", (code) => reject(new Error(`${role} process exited (${code}): ${stderr.join("")}`)));
  });
  return { child, url, stderr };
}

/** Stops a process and waits for it to exit. */
async function stopProcess(p: Proc | undefined): Promise<void> {
  if (!p || p.child.exitCode !== null) return;
  await new Promise<void>((resolve) => { p.child.once("exit", () => resolve()); p.child.kill("SIGTERM"); });
}

/** Calls one tool on an MCP process with a bearer token and returns the gateway's facts block. */
async function callTool(url: string, token: string, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const r = await fetch(`${url}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` }, body: JSON.stringify(toolCallBody(tool, args)) });
  expect(r.status).toBe(200);
  const result = (JSON.parse(await r.text()) as { result: { content: Array<{ text: string }> } }).result;
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

describe("the MCP endpoint and the approval page as separate processes sharing Postgres", () => {
  let db: TestDatabase;
  let dir: string;
  let fake: FakeServiceNowHttp;
  let idp: FakeOidcProvider;
  let mock: MockServiceNow;
  let mcp1: Proc | undefined;
  let mcp2: Proc | undefined;
  let page: Proc | undefined;
  let pageUrl: string;
  const real = { now: () => Date.now() };

  beforeAll(async () => {
    db = await freshDatabase();
    dir = mkdtempSync(join(tmpdir(), "aag-proc-"));
    mock = new MockServiceNow(new ManualClock(START));
    fake = await FakeServiceNowHttp.start(mock);
    idp = await FakeOidcProvider.start({ clock: real, ...APPROVER_CLIENT, groups: GROUPS });
    const keys = await testKeys();
    const port = await freePort();
    pageUrl = `http://127.0.0.1:${port}`;
    idp.redirectUris.add(`${pageUrl}/callback`);
    const env: Record<string, string> = {
      AAG_PROC_DB_URL: db.url, AAG_PROC_AUDIT_FILE: join(dir, "audit.jsonl"), AAG_PROC_JWKS: JSON.stringify(keys.jwks),
      AAG_PROC_ISSUER: ISSUER, AAG_PROC_RESOURCE: RESOURCE, AAG_PROC_APPS: ALLOWED_APPS.join(","),
      AAG_PROC_SN_URL: fake.url, AAG_PROC_SN_TOKENS: JSON.stringify(Object.fromEntries(ALL_PEOPLE.map((p) => [p, fake.issueToken(p)]))),
      AAG_PROC_PAGE_PORT: String(port),
      AAG_PROC_OIDC: JSON.stringify({ issuer: idp.issuer, authorizationEndpoint: idp.authorizationEndpoint, tokenEndpoint: idp.tokenEndpoint, userinfoEndpoint: idp.userinfoEndpoint, jwks: idp.publicJwks, ...APPROVER_CLIENT }),
    };
    // The first process applies the migrations; the others start together and find them done.
    mcp1 = await startProcess("mcp", env);
    [mcp2, page] = await Promise.all([startProcess("mcp", env), startProcess("approver", env)]);
  }, 60_000);

  afterAll(async () => {
    await Promise.all([stopProcess(mcp1), stopProcess(mcp2), stopProcess(page)]);
    await fake?.close();
    await idp?.close();
    await db?.drop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("each process serves only its own surface", async () => {
    expect((await fetch(`${mcp1!.url}/proposals`)).status).not.toBe(200);
    expect((await fetch(`${page!.url}/mcp`, { method: "POST" })).status).not.toBe(200);
    expect(page!.url).toBe(pageUrl);
  });

  it("a change asked through one MCP process, approved on the page process, and retried at two MCP processes at once lands exactly once", async () => {
    const clock = new ManualClock(new Date(real.now()).toISOString());
    const aliceToken = await signToken(clock, { sub: alice, expiresIn: 3600 });
    const args = { number: "INC0010002", close_code: "Solved (Permanently)", close_notes: "Fixed across processes." };
    const asked = await callTool(mcp1!.url, aliceToken, "resolve_incident", args);
    expect(asked).toMatchObject({ verdict: "ask", status: "pending_approval" });
    const id = asked.proposal_id as string;

    // The page process sees the proposal the MCP process made, and carla approves it there.
    idp.user = carla;
    const browser = new Browser();
    const list = await browser.go(`${pageUrl}/proposals`);
    expect(list.status).toBe(200);
    expect(list.text).toContain(id);
    const detail = await browser.go(`${pageUrl}/proposals/${id}`);
    expect(detail.status).toBe(200);
    const approved = await browser.request(`${pageUrl}/proposals/${id}/approve`, { form: { csrf: csrfOf(detail.text), hash: hashOf(detail.text) } });
    expect(approved.status).toBe(200);
    expect(mock.history()).toHaveLength(0);

    // Alice's agent retries at both MCP processes at once, several times each.
    const retries = await Promise.all([mcp1, mcp2, mcp1, mcp2, mcp1, mcp2].map((p) => callTool(p!.url, aliceToken, "resolve_incident", args)));
    const hist = mock.history();
    expect(hist).toHaveLength(1);
    expect(hist[0]).toMatchObject({ number: "INC0010002", actor: alice });
    expect(retries.some((r) => r.status === "applied" || r.status === "done")).toBe(true);
    expect(mock.rawRecord("incident", "INC0010002")!.sys_mod_count).toBe("1");

    // One audit chain, written by all three processes, intact.
    const sink = new FileAuditSink(join(dir, "audit.jsonl"));
    expect((await verifySink(sink)).ok).toBe(true);
    const recs = await readRecords(sink);
    expect(recs.filter((r) => r.stage === "result" && r.writeSeq === hist[0]!.seq)).toHaveLength(1);
    expect(recs.some((r) => r.ruleId === "approval.recorded" && r.approver === carla)).toBe(true);
    expect(recs.some((r) => r.ruleId === "approver.signin")).toBe(true);
  });
});
