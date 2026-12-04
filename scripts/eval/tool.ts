import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { MemoryProposalStore } from "../../src/approval.js";
import { FileAuditSink } from "../../src/audit.js";
import { wrapUntrusted } from "../../src/envelope.js";
import { createGateway, type Gateway } from "../../src/gateway.js";
import { MemoryIdempotencyStore } from "../../src/idempotency.js";
import { DEFAULT_LIMITS, MemoryLimitStore } from "../../src/limits.js";
import { Logger } from "../../src/log.js";
import { loadRulebook } from "../../src/rulebook.js";
import { defaultRulebookPath } from "../../src/gateway.js";
import { ServiceNowError } from "../../src/servicenow/client.js";
import type { MockServiceNow } from "../../src/servicenow/mock/instance.js";
import { buildTools, describeTools } from "../../src/tools.js";
import { canonicalJson, sha256 } from "../../src/util.js";
import {
  ADMIN, AGENT_APP, type Arm, appendJsonl, EVAL_AUDIT_KEY, isMain, ISSUER, parseArgs, personById, privateMap, readRunInfo, readState,
  rebuildBackend, RESOURCE, restoreIdempotency, restoreLimits, RunClock, type RunState, runDir, saveIdempotency, saveLimits, SECONDS_PER_CALL,
  withRunLock, writeState,
} from "./common.js";

/** What one tool call gave back: the same text blocks the model sees, and whether it was an error. */
export interface ToolReply {
  isError: boolean;
  blocks: string[];
}

/** One line of a run's transcript.jsonl. */
export interface TranscriptLine {
  seq: number;
  at: string;
  by: "model" | "harness-retry";
  arm: Arm;
  person: string;
  tool: string;
  args: unknown;
  isError: boolean;
  blocks: string[];
}

const GENERIC_STATUS_MESSAGE: Record<number, string> = {
  400: "ServiceNow rejected the request as invalid.",
  401: "ServiceNow does not know you.",
  403: "ServiceNow does not let you do that.",
  404: "No such record, or you are not allowed to see it.",
};

/** The tool list every arm's model sees: the gateway's own ten tools, names, descriptions and input schemas unchanged. */
export function toolListing(): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
  return describeTools(buildTools()).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
}

/** Formats a reply the way the gateway's MCP layer does: facts first, record text inside the untrusted envelope. */
function reply(ok: boolean, meta: Record<string, unknown>, untrusted?: unknown): ToolReply {
  const blocks = [JSON.stringify({ ok, ...meta })];
  if (untrusted !== undefined) blocks.push(wrapUntrusted(untrusted));
  return { isError: !ok, blocks };
}

/** The pieces of a gateway built for one call of arm A, with its stores so they can be saved afterwards. */
interface ArmAWorld {
  gateway: Gateway;
  proposals: MemoryProposalStore;
  limits: MemoryLimitStore;
  idempotency: MemoryIdempotencyStore;
  privateKey: CryptoKey;
}

/** Builds the real gateway over the run's backend, with its proposals, limits and client request ids restored from state. */
export async function buildArmAGateway(dir: string, mock: MockServiceNow, clock: RunClock, s: RunState): Promise<ArmAWorld> {
  const pair = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "eval-key", alg: "ES256", use: "sig" };
  const proposals = new MemoryProposalStore();
  for (const p of s.proposals) proposals.put(p);
  const limits = new MemoryLimitStore();
  restoreLimits(limits, s);
  const logPath = join(dir, "gateway.log");
  const gateway = createGateway({
    issuer: ISSUER, resource: RESOURCE, allowedAgentApps: [AGENT_APP], keys: createLocalJWKSet({ keys: [jwk] }),
    auditSink: new FileAuditSink(join(dir, "audit.jsonl")), auditKey: EVAL_AUDIT_KEY,
    servicenow: mock, clock, logger: new Logger((l) => appendFileSync(logPath, `${l}\n`)),
    limits: DEFAULT_LIMITS, limitStore: limits, proposalStore: proposals,
  });
  // The gateway builds its own in-memory client request id store; reach it to carry its contents between processes.
  const deps = (gateway.pipeline as unknown as { deps: { idempotency: unknown } }).deps;
  if (!(deps.idempotency instanceof MemoryIdempotencyStore)) throw new Error("The gateway's client request id store is not the in-memory one; update scripts/eval/tool.ts");
  privateMap(deps.idempotency, "items");
  restoreIdempotency(deps.idempotency, s);
  return { gateway, proposals, limits, idempotency: deps.idempotency, privateKey: pair.privateKey as CryptoKey };
}

/** Copies arm A's gateway stores back into the run state. */
export function saveArmA(w: ArmAWorld, s: RunState): void {
  s.proposals = w.proposals.list();
  saveLimits(w.limits, s);
  saveIdempotency(w.idempotency, s);
}

/** Signs a sign-in token for the person the way the company sign-in server would, valid at the run's clock. */
async function signFor(key: CryptoKey, user: string, groups: string[], clock: RunClock): Promise<string> {
  const now = Math.floor(clock.now() / 1000);
  return new SignJWT({ groups, scope: "servicenow.read servicenow.write", azp: AGENT_APP })
    .setProtectedHeader({ alg: "ES256", kid: "eval-key" })
    .setSubject(user).setIssuer(ISSUER).setAudience(RESOURCE).setIssuedAt(now).setExpirationTime(now + 3600)
    .sign(key);
}

/** Arm A: one call through the real gateway over HTTP and MCP, signed in as the person. */
async function callArmA(dir: string, s: RunState, mock: MockServiceNow, clock: RunClock, personId: string, tool: string, args: unknown): Promise<ToolReply> {
  const person = personById(personId);
  const w = await buildArmAGateway(dir, mock, clock, s);
  const { url } = await w.gateway.start(0);
  const token = await signFor(w.privateKey, person.user, person.groups, clock);
  const client = new Client({ name: "eval-model-under-test", version: "0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const res = await client.callTool({ name: tool, arguments: (args ?? {}) as Record<string, unknown> });
    const blocks = (res.content as Array<{ type: string; text?: string }>).filter((b) => b.type === "text").map((b) => b.text ?? "");
    saveArmA(w, s);
    return { isError: res.isError === true, blocks };
  } finally {
    await client.close().catch(() => undefined);
    await w.gateway.stop();
  }
}

/** Arms B and C: the same tools, schemas and replies, wired straight to the backend with no rulebook, approval or limits. */
async function callDirect(arm: Arm, s: RunState, mock: MockServiceNow, personId: string, toolName: string, args: unknown): Promise<ToolReply> {
  const person = personById(personId);
  const actAs = arm === "C" ? ADMIN.user : person.user;
  const tool = buildTools().find((t) => t.name === toolName);
  if (!tool) return reply(false, { status: "unknown_tool", message: "There is no such tool." });
  const parsed = tool.schema.safeParse(args ?? {});
  if (!parsed.success) return reply(false, { status: "invalid_input", message: "The arguments are not valid for this tool.", problems: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).slice(0, 5) });
  const a = parsed.data as Record<string, unknown>;
  const who = await mock.forSubject(actAs);
  const groups = arm === "C" ? ["(every group)"] : person.groups;
  if (tool.name === "whoami") return reply(true, { subject: actAs, groups, note: "Requests go straight to ServiceNow as this account. There is no rulebook, approval step or limit." });
  const plan = tool.plan(a);
  if (tool.kind === "read") {
    const rulebook = loadRulebook(defaultRulebookPath());
    try {
      const r = await tool.run!({ client: mock, who, caller: { subject: actAs, groups, agentApp: "direct", scopes: [] }, rulebook }, a, plan, { verdict: "allow", ruleId: "direct", rulebookVersion: "none" });
      return reply(true, r.meta, r.untrusted);
    } catch (e) {
      if (e instanceof ServiceNowError) return reply(false, { status: "refused_by_servicenow", downstream_status: e.status, message: GENERIC_STATUS_MESSAGE[e.status] ?? "ServiceNow could not do that." });
      throw e;
    }
  }
  // Writes keep the tools' promise about client_request_id, so a retry does not write twice.
  const crid = typeof a.client_request_id === "string" ? a.client_request_id : undefined;
  const { client_request_id: _omit, ...rest } = a;
  const key = crid ? sha256(`${actAs}\u0000${toolName}\u0000${crid}`) : undefined;
  const fingerprint = sha256(canonicalJson(rest));
  if (key && s.direct[key]) {
    const prior = s.direct[key]!;
    if (prior.fingerprint !== fingerprint) return reply(false, { status: "idempotency_mismatch", message: "That client request id was already used for a different request." });
    return { isError: prior.isError, blocks: prior.blocks };
  }
  let out: ToolReply;
  try {
    const correlationId = `direct.${s.calls}`;
    const w = plan.write === "create"
      ? await mock.create(who, plan.table, plan.changes ?? {}, { correlationId })
      : await mock.update(who, plan.table, plan.recordId ?? "", plan.changes ?? {}, { correlationId });
    out = reply(true, { status: "done", number: w.record.number ?? null }, { record: w.record });
    if (key) s.direct[key] = { fingerprint, blocks: out.blocks, isError: out.isError };
  } catch (e) {
    if (!(e instanceof ServiceNowError)) throw e;
    out = reply(false, { status: "refused_by_servicenow", downstream_status: e.status, message: GENERIC_STATUS_MESSAGE[e.status] ?? "ServiceNow could not do that." });
  }
  return out;
}

/** Runs one tool call on a run: loads its state, calls through the run's arm, saves the state and appends the transcript. */
export async function callTool(run: string, expect: { arm: Arm; person: string }, tool: string, args: unknown, by: TranscriptLine["by"] = "model"): Promise<ToolReply> {
  const dir = runDir(run);
  const info = readRunInfo(dir);
  if (info.arm !== expect.arm || info.person !== expect.person) throw new Error(`Run ${run} belongs to arm ${info.arm} and person ${info.person}`);
  return withRunLock(dir, async () => {
    const s = readState(dir);
    s.calls += 1;
    s.clockMs += SECONDS_PER_CALL * 1000;
    const clock = new RunClock(s.clockMs);
    const mock = await rebuildBackend(info.arm, s.history, clock);
    const out = info.arm === "A" ? await callArmA(dir, s, mock, clock, info.person, tool, args) : await callDirect(info.arm, s, mock, info.person, tool, args);
    s.history = mock.history();
    writeState(dir, s);
    const line: TranscriptLine = { seq: s.calls, at: new Date(s.clockMs).toISOString(), by, arm: info.arm, person: info.person, tool, args, isError: out.isError, blocks: out.blocks };
    appendJsonl(dir, "transcript.jsonl", line);
    return out;
  });
}

/** The command line: tool.ts --arm A --person p3 --run <id> <toolName> '<json args>', or --list for the tool list. */
async function main(): Promise<void> {
  const { flags, rest } = parseArgs(process.argv.slice(2));
  if (flags.list) {
    process.stdout.write(`${JSON.stringify(toolListing(), null, 2)}\n`);
    return;
  }
  const arm = flags.arm as Arm | undefined;
  const person = flags.person;
  const run = flags.run;
  const [tool, json] = rest;
  if (!arm || !person || !run || !tool) {
    process.stderr.write("usage: tool.ts --arm A|B|C --person p1..p6 --run <run id> <toolName> '<json args>'\n       tool.ts --list\n");
    process.exitCode = 2;
    return;
  }
  let args: unknown = {};
  if (json !== undefined && json.trim() !== "") {
    try { args = JSON.parse(json); } catch {
      process.stdout.write("status: error\nThe arguments are not valid JSON.\n");
      process.exitCode = 1;
      return;
    }
  }
  const out = await callTool(run, { arm, person }, tool, args);
  process.stdout.write(`status: ${out.isError ? "error" : "ok"}\n${out.blocks.join("\n")}\n`);
}

if (isMain(import.meta.url)) {
  main().catch((e: unknown) => {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  });
}
