import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createLocalJWKSet, exportJWK, generateKeyPair, type JSONWebKeySet, type JWK, SignJWT } from "jose";
import { FileAuditSink, readRecords, type AuditRecord } from "../src/audit.js";
import { ManualClock } from "../src/clock.js";
import { unwrapUntrusted } from "../src/envelope.js";
import { createGateway, type Gateway, type GatewayConfig } from "../src/gateway.js";
import type { ApprovalHooks } from "../src/approval.js";
import type { LimitConfig, LimitStore } from "../src/limits.js";
import type { JWTVerifyGetKey } from "jose";
import { Logger } from "../src/log.js";
import { runWithInbound } from "../src/identity/inbound.js";
import { TokenExchangeProvider } from "../src/identity/token-exchange.js";
import { composeServiceNow, makeCredential, ProviderIdentity } from "../src/identity/types.js";
import { FakeTokenEndpoint } from "./fakes/token-endpoint.js";
import type { DownstreamIdentity, ServiceNowClient } from "../src/servicenow/client.js";
import { PEOPLE } from "../src/servicenow/mock/fixtures.js";
import { MockServiceNow } from "../src/servicenow/mock/instance.js";
import { RestServiceNowClient } from "../src/servicenow/rest.js";
import { type FakeOptions, FakeServiceNowHttp, WRITE_CHECK_PATH } from "./fakes/servicenow-http.js";
import type { Database } from "../src/store/db.js";
import { sharedStores } from "../src/store/postgres.js";
import { freshDatabase, type TestDatabase } from "./pg.js";

export const ISSUER = "https://login.example.test/";
export const RESOURCE = "https://gateway.example.test/mcp";
export const APP = "agent-helpdesk";
/** The ServiceNow resource an exchanged token is for, and the gateway's client login at the fake token endpoint. */
export const SN_AUDIENCE = "https://servicenow.example.test/";
export const EXCHANGE_CLIENT = { clientId: "agent-access-gateway", clientSecret: "client-secret-value" };
export const ALLOWED_APPS =["agent-helpdesk", "agent-readonly"];
export const START = "2026-12-01T10:00:00.000Z";
export { PEOPLE };

/** The groups the sign-in server would put in each person's token. */
export const GROUPS: Record<string, string[]> = {
  "alice.okafor": ["service-desk-alpha"],
  "ben.lindqvist": ["service-desk-bravo"],
  "carla.mendes": ["service-desk-alpha", "hr-case-team", "team-managers"],
  "dmitri.volkov": ["change-advisory", "security-operations", "change-managers"],
  "tomas.brandt": ["vendor-desk"],
  "hana.petrova": [],
};

export const ALL_PEOPLE = Object.values(PEOPLE);

/** A signing key pair plus its public key set, made locally for tests. */
export interface TestKeys {
  privateKey: CryptoKey;
  otherPrivateKey: CryptoKey;
  jwks: JSONWebKeySet;
  kid: string;
}

let cached: Promise<TestKeys> | undefined;

/** Generates (once) the key pair used to sign test tokens, and a second pair that is not in the key set. */
export function testKeys(): Promise<TestKeys> {
  cached ??= (async () => {
    const good = await generateKeyPair("ES256");
    const other = await generateKeyPair("ES256");
    const jwk: JWK = { ...(await exportJWK(good.publicKey)), kid: "test-key-1", alg: "ES256", use: "sig" };
    return { privateKey: good.privateKey as CryptoKey, otherPrivateKey: other.privateKey as CryptoKey, jwks: { keys: [jwk] }, kid: "test-key-1" };
  })();
  return cached;
}

export interface TokenOptions {
  sub?: string;
  groups?: string[];
  azp?: string | null;
  scope?: string;
  iss?: string;
  aud?: string;
  /** Seconds from the clock's start until expiry. */
  expiresIn?: number;
  signWithOtherKey?: boolean;
  extra?: Record<string, unknown>;
}

/** Signs a token for a person the way a company sign-in server would. */
export async function signToken(clock: ManualClock, o: TokenOptions = {}): Promise<string> {
  const keys = await testKeys();
  const sub = o.sub ?? PEOPLE.alice;
  const nowSec = Math.floor(clock.now() / 1000);
  const claims: Record<string, unknown> = { groups: o.groups ?? GROUPS[sub] ?? [], scope: o.scope ?? "servicenow.read servicenow.write", ...o.extra };
  if (o.azp !== null) claims.azp = o.azp ?? APP;
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "ES256", kid: keys.kid })
    .setSubject(sub)
    .setIssuer(o.iss ?? ISSUER)
    .setAudience(o.aud ?? RESOURCE)
    .setIssuedAt(nowSec)
    .setExpirationTime(nowSec + (o.expiresIn ?? 3600))
    .sign(o.signWithOtherKey ? keys.otherPrivateKey : keys.privateKey);
}

export interface Reply {
  isError: boolean;
  /** The gateway's own facts. */
  meta: Record<string, unknown>;
  /** The record text, unwrapped from the untrusted envelope. */
  data: unknown;
  /** Every text block, joined, for leak scans. */
  allText: string;
}

/** Which ServiceNow the gateway talks to: the in-memory mock directly, or the REST client against the HTTP fake backed by the same mock. */
export type Backend = "mock" | "rest" | "exchange";

/**
 * The backend a test run uses unless the test names one: AAG_BACKEND=rest selects the REST client with opaque
 * per person tokens, AAG_BACKEND=exchange the REST client with real token exchange against the fake token endpoint,
 * anything else the mock.
 */
export function defaultBackend(): Backend {
  return process.env.AAG_BACKEND === "rest" ? "rest" : process.env.AAG_BACKEND === "exchange" ? "exchange" : "mock";
}

/** Changes to how the rest backend is built: a different source of ServiceNow credentials, a recording fetch, or a fake that validates tokens itself. */
export interface RestSetup {
  /** Replaces the default identity, which hands each person an opaque token the fake issued. Gets the fake and every sign-in token minted so far. */
  identity?: (fake: FakeServiceNowHttp, issued: string[]) => DownstreamIdentity;
  fetch?: typeof fetch;
  fakeOptions?: FakeOptions;
}

export interface HarnessOptions {
  /** Defaults to defaultBackend(). */
  backend?: Backend;
  /** Only used with the rest backend. */
  rest?: RestSetup;
  limits?: Partial<LimitConfig>;
  hooks?: ApprovalHooks;
  proposalTtlSeconds?: number;
  failAudit?: { value: boolean };
  /** Extra claims put in every token the harness mints, e.g. a canary secret. */
  tokenExtra?: Record<string, unknown>;
  /** Where shared state lives. Defaults to defaultStore(): a fresh Postgres database per harness, or this process's memory. */
  store?: Store;
  /**
   * With the exchange backend, run approvals and rejections without the stand-in that puts a token minted by the
   * harness in context, so a caller (the approval page) supplies the approver's own token instead.
   */
  noApprovalContext?: boolean;
  /** A rulebook file to load instead of the shipped one. */
  rulebookPath?: string;
  /** Wraps the key lookup the pass checker uses, e.g. to make the signing keys unreachable for a while. */
  wrapKeys?: (keys: JWTVerifyGetKey) => JWTVerifyGetKey;
  /** A limit store to use instead of a new in-memory one (memory store only), e.g. one that fails like a lost database. */
  limitStore?: LimitStore;
  /** Extra gateway settings, passed through as given. */
  gateway?: Partial<GatewayConfig>;
  /** Leaves out ServiceNow's write check, as against an instance without the endpoint, so changes are queued unchecked. */
  noWriteCheck?: boolean;
  /** Wraps the finished ServiceNow backend, e.g. to put Jira beside it. */
  wrapBackend?: (servicenow: ServiceNowClient & DownstreamIdentity) => ServiceNowClient & DownstreamIdentity;
}

/** Where a harness keeps proposals, counters, client request ids and sign-in failure counts. */
export type Store = "memory" | "postgres";

/** The store a test run uses unless the test names one: AAG_STORE=postgres selects the Postgres stores. */
export function defaultStore(): Store {
  return process.env.AAG_STORE === "postgres" ? "postgres" : "memory";
}

/** A whole gateway on an ephemeral port, with a mock ServiceNow, a file audit log and captured logs. */
export interface Harness {
  clock: ManualClock;
  backend: Backend;
  /** The HTTP fake, present with the rest backend. */
  fake: FakeServiceNowHttp | undefined;
  /** The fake token endpoint, present with the exchange backend. */
  idp: FakeTokenEndpoint | undefined;
  /** The in-memory instance. With the rest backend it sits behind the fake and is still the outside truth. */
  mock: MockServiceNow;
  gateway: Gateway;
  url: string;
  auditPath: string;
  logs: string[];
  /** Every token the harness has minted. */
  issued: string[];
  /** The test database and its pool, present with the Postgres store. */
  database: { test: TestDatabase; db: Database } | undefined;
  token(person: string, over?: TokenOptions): Promise<string>;
  /** Calls one tool as a person over real HTTP and the MCP client. */
  call(person: string, tool: string, args?: Record<string, unknown>): Promise<Reply>;
  /** Sends a raw JSON-RPC request with an optional bearer token. */
  raw(token: string | undefined, body: unknown, method?: string): Promise<{ status: number; headers: Headers; text: string }>;
  records(): Promise<AuditRecord[]>;
  close(): Promise<void>;
}

const BIG: LimitConfig = {
  person: { capacity: 10_000, refillPerSecond: 1000 },
  app: { capacity: 10_000, refillPerSecond: 1000 },
  tool: { capacity: 10_000, refillPerSecond: 1000 },
  global: { capacity: 10_000, refillPerSecond: 1000 },
  dailyChangesPerPerson: 1000,
};

/** Starts a full gateway for a test. Always call close() afterwards. */
export async function startHarness(opts: HarnessOptions = {}): Promise<Harness> {
  const keys = await testKeys();
  const clock = new ManualClock(START);
  const mock = new MockServiceNow(clock);
  const backend = opts.backend ?? defaultBackend();
  let servicenow: ServiceNowClient & DownstreamIdentity = mock;
  let fake: FakeServiceNowHttp | undefined;
  const issued: string[] = [];
  let idp: FakeTokenEndpoint | undefined;
  if (backend === "exchange") {
    idp = await FakeTokenEndpoint.start({
      clock, clientId: EXCHANGE_CLIENT.clientId, clientSecret: EXCHANGE_CLIENT.clientSecret, resource: SN_AUDIENCE,
      inbound: { keys: createLocalJWKSet(keys.jwks), issuer: ISSUER, audience: RESOURCE },
    });
  }
  if (backend === "rest" || backend === "exchange") {
    const f = await FakeServiceNowHttp.start(mock, idp ? { resolveToken: (t) => idp!.personOf(t) } : opts.rest?.fakeOptions);
    fake = f;
    // Each person gets one opaque token of their own for ServiceNow; it has nothing to do with the token they sign in with.
    const tokens = new Map<string, string>();
    const exchange = idp ? new ProviderIdentity(new TokenExchangeProvider({ tokenEndpoint: idp.tokenEndpoint, ...EXCHANGE_CLIENT, audience: SN_AUDIENCE, allowInsecureHttp: true, clock, ...(opts.rest?.fetch ? { fetch: opts.rest.fetch } : {}) })) : undefined;
    const identity: DownstreamIdentity = exchange ?? opts.rest?.identity?.(f, issued) ?? {
      async forSubject(subject) {
        let t = tokens.get(subject);
        if (!t) { t = f.issueToken(subject); tokens.set(subject, t); }
        return makeCredential(subject, t, null);
      },
    };
    servicenow = composeServiceNow(new RestServiceNowClient({ baseUrl: f.url, allowInsecureHttp: true, historyTable: "sys_audit", writeCheckPath: WRITE_CHECK_PATH, clock, ...(opts.rest?.fetch ? { fetch: opts.rest.fetch } : {}) }), identity);
  }
  if (opts.noWriteCheck) {
    const { checkWrite: _dropped, ...rest } = composeServiceNow(servicenow, servicenow);
    servicenow = rest;
  }
  if (opts.wrapBackend) servicenow = opts.wrapBackend(servicenow);
  const dir = mkdtempSync(join(tmpdir(), "aag-"));
  const sink = new FileAuditSink(join(dir, "audit.jsonl"));
  const logs: string[] = [];
  const logger = new Logger((l) => logs.push(l));
  let database: { test: TestDatabase; db: Database } | undefined;
  if ((opts.store ?? defaultStore()) === "postgres") {
    const test = await freshDatabase();
    database = { test, db: await test.open() };
  }
  const auditSink = opts.failAudit
    ? { append: async (l: string) => { if (opts.failAudit!.value) throw new Error("audit disk unavailable"); await sink.append(l); }, readAll: () => sink.readAll() }
    : sink;
  const gateway = createGateway({
    issuer: ISSUER, resource: RESOURCE, allowedAgentApps: ALLOWED_APPS,
    keys: opts.wrapKeys ? opts.wrapKeys(createLocalJWKSet(keys.jwks)) : createLocalJWKSet(keys.jwks),
    auditSink, servicenow, clock, logger,
    ...(opts.rulebookPath ? { rulebookPath: opts.rulebookPath } : {}),
    ...(opts.limitStore ? { limitStore: opts.limitStore } : {}),
    ...opts.gateway,
    ...(database ? { shared: sharedStores(database.db, clock, logger) } : {}),
    limits: { ...BIG, ...opts.limits },
    ...(opts.hooks ? { hooks: opts.hooks } : {}),
    ...(opts.proposalTtlSeconds !== undefined ? { proposalTtlSeconds: opts.proposalTtlSeconds } : {}),
  });
  const { url } = await gateway.start(0);
  const clients = new Map<string, Client>();

  const token = async (person: string, over: TokenOptions = {}) => {
    const t = await signToken(clock, { sub: person, ...over, extra: { ...opts.tokenExtra, ...over.extra } });
    issued.push(t);
    return t;
  };

  if (idp && !opts.noApprovalContext) {
    // The approval surface does not exist yet. Stand in for it: an approval or a rejection runs in the approver's own
    // request context, and a direct apply runs in the requester's, exactly as a request of theirs would.
    const a = gateway.approval;
    const inContext = async <T>(subject: string | undefined, run: () => Promise<T>): Promise<T> => {
      if (!subject) return run();
      const t = await token(subject, { expiresIn: 3 * 86400 });
      return runWithInbound(subject, t, run);
    };
    const { approve, recordApproval, reject, applyApproved } = { approve: a.approve.bind(a), recordApproval: a.recordApproval.bind(a), reject: a.reject.bind(a), applyApproved: a.applyApproved.bind(a) };
    a.approve = (id, who, rid) => inContext(who.subject, () => approve(id, who, rid));
    a.recordApproval = (id, who, rid) => inContext(who.subject, () => recordApproval(id, who, rid));
    a.reject = (id, who, rid) => inContext(who.subject, () => reject(id, who, rid));
    a.applyApproved = (id, rid) => inContext(gateway.proposals.get(id)?.requester, () => applyApproved(id, rid));
  }

  async function clientFor(person: string): Promise<Client> {
    const existing = clients.get(person);
    if (existing) return existing;
    const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${await token(person, { expiresIn: 3 * 86400 })}` } } });
    const client = new Client({ name: "test-agent", version: "0" });
    await client.connect(transport);
    clients.set(person, client);
    return client;
  }

  return {
    clock, backend, fake, idp, mock, gateway, url, auditPath: sink.path, logs, issued, database, token,
    async call(person, tool, args = {}) {
      const client = await clientFor(person);
      const res = await client.callTool({ name: tool, arguments: args });
      const blocks = (res.content as Array<{ type: string; text?: string }>).filter((b) => b.type === "text").map((b) => b.text ?? "");
      const meta = JSON.parse(blocks[0] ?? "{}") as Record<string, unknown>;
      const envelope = blocks[1];
      return { isError: res.isError === true, meta, data: envelope ? unwrapUntrusted(envelope) : undefined, allText: blocks.join("\n") };
    },
    async raw(tok, body, method = "POST") {
      const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
      if (tok) headers.Authorization = `Bearer ${tok}`;
      const r = await fetch(`${url}/mcp`, { method, headers, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, headers: r.headers, text: await r.text() };
    },
    records: () => readRecords(sink),
    async close() {
      for (const c of clients.values()) await c.close().catch(() => undefined);
      await gateway.stop();
      await fake?.close();
      await idp?.close();
      if (database) { await gateway.shared?.proposals.flush(); await database.db.close(); await database.test.drop(); }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A JSON-RPC tools/call body for raw requests. */
export function toolCallBody(name: string, args: Record<string, unknown> = {}, id = 1): unknown {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } };
}

/** Calls a tool with an exact token over raw HTTP and parses the reply like Harness.call does. */
export async function callWithToken(h: Harness, token: string, tool: string, args: Record<string, unknown> = {}): Promise<Reply & { status: number }> {
  const r = await h.raw(token, toolCallBody(tool, args));
  if (r.status !== 200) return { status: r.status, isError: true, meta: {}, data: undefined, allText: r.text };
  const result = (JSON.parse(r.text) as { result: { content: Array<{ text: string }>; isError?: boolean } }).result;
  const blocks = result.content.map((b) => b.text);
  return { status: r.status, isError: result.isError === true, meta: JSON.parse(blocks[0] ?? "{}") as Record<string, unknown>, data: blocks[1] ? unwrapUntrusted(blocks[1]) : undefined, allText: blocks.join("\n") };
}
