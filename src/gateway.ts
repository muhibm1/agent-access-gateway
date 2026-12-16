import { fileURLToPath } from "node:url";
import type { JWTVerifyGetKey } from "jose";
import { ApprovalService, type ApprovalHooks, MemoryProposalStore, type ProposalStore } from "./approval.js";
import { type AuditAnchor, AuditLog, type AuditSink } from "./audit.js";
import { type Clock, systemClock } from "./clock.js";
import { GatewayHttp } from "./http.js";
import { MemoryIdempotencyStore } from "./idempotency.js";
import { DEFAULT_LIMITS, type LimitConfig, Limiter, type LimitStore, MemoryLimitStore, type RequestLimiter, SharedLimiter } from "./limits.js";
import { describeError, Logger } from "./log.js";
import { PassChecker } from "./passcheck.js";
import { Pipeline } from "./pipeline.js";
import { MemoryPauseStore, PauseSwitch } from "./pause.js";
import { databaseCheck, keysCheck, type KeysCheckOptions, type ReadinessCheck } from "./readiness.js";
import { loadRulebook, type Rulebook } from "./rulebook.js";
import { DEFAULT_SIGN_IN_LIMIT, type FailedSignInLimiter, type SignInLimit, SignInGuard } from "./signinguard.js";
import type { SharedStores } from "./store/postgres.js";
import { RoutedBackend } from "./jira/router.js";
import { type MemoryOptions, MemoryService } from "./memory/service.js";
import { KnowledgePacks, type KnowledgePackSettings } from "./knowledge/pack.js";
import { MemoryNoteStore, PgNoteStore } from "./memory/store.js";
import type { DownstreamIdentity, ServiceNowClient } from "./servicenow/client.js";
import { buildTools, toolFingerprint, type ToolDef } from "./tools.js";

export interface GatewayConfig {
  issuer: string;
  /** This gateway's resource id; tokens must be issued for exactly this audience. */
  resource: string;
  allowedAgentApps: string[];
  keys: JWTVerifyGetKey;
  /** Where audit records go. With `shared`, the database table is the record and this sink receives a copy of each. */
  auditSink: AuditSink;
  /** The key for the audit chain's HMAC. If omitted it is read from GATEWAY_AUDIT_KEY_FILE (or GATEWAY_AUDIT_KEY); with neither, start-up fails. */
  auditKey?: Buffer;
  /** Receives the audit anchor (record count and head MAC) after every write. Defaults to logging it as an "audit_anchor" event. */
  onAuditAnchor?: (anchor: AuditAnchor) => void | Promise<void>;
  /** The system of record and how to act as a person in it. The mock is the only backend for now. */
  servicenow: ServiceNowClient & DownstreamIdentity;
  rulebookPath?: string;
  limits?: LimitConfig;
  limitStore?: LimitStore;
  /** How many failed sign-ins one source may make per window before it is refused with 429. */
  signInLimit?: SignInLimit;
  proposalStore?: ProposalStore;
  proposalTtlSeconds?: number;
  clock?: Clock;
  logger?: Logger;
  hooks?: ApprovalHooks;
  publicBaseUrl?: string;
  /**
   * The shared database stores. When given, proposals, limit counters, client request ids, failed sign-in counts and
   * approver sessions live there, and the audit log takes the database's writer lock before every append, so several
   * processes can share one database and one audit file. Without them everything is in this process's memory.
   */
  shared?: SharedStores;
  /** How long one process holds the right to apply a proposal before another may take over, in seconds. */
  applyLeaseSeconds?: number;
  /** How long one attempt holds a client request id before another may take over, in seconds. */
  claimLeaseSeconds?: number;
  /** The identity provider's JWKS address, checked by /readyz. Without it (keys given locally) that check is left out. */
  jwksUrl?: string;
  /** How /readyz checks the signing keys. */
  keysCheck?: KeysCheckOptions;
  /**
   * Turns on agent memory: notes an agent keeps for its person or their group, each line tied to the records it came
   * from. Off by default; with it off the tool list is unchanged. The notes live in the shared database when there is one.
   */
  memory?: MemoryOptions;
  /**
   * Turns on preloaded knowledge: a load_knowledge_pack tool that hands an agent every published, settled article the
   * person may read in one block it can keep, instead of searching for each question. Off by default.
   */
  knowledge?: Partial<KnowledgePackSettings>;
}

export interface Gateway {
  http: GatewayHttp;
  pipeline: Pipeline;
  approval: ApprovalService;
  /** The proposal store, exposed so tests can simulate tampering with stored data. */
  proposals: ProposalStore;
  audit: AuditLog;
  /** Where the audit records are kept: the database table with a shared database, otherwise auditSink itself. */
  auditStore: AuditSink;
  rulebook: Rulebook;
  limiter: RequestLimiter;
  /** Counts failed sign-ins on the approval page, with the same limit and store as the MCP endpoint's. */
  approverSignInGuard: FailedSignInLimiter;
  /** The shared database stores, when the gateway runs on them. */
  shared: SharedStores | undefined;
  /** The system of record the gateway acts in, shared with the approval page for the approver's read check. */
  servicenow: ServiceNowClient & DownstreamIdentity;
  clock: Clock;
  logger: Logger;
  tools: ToolDef[];
  /** SHA-256 over the tool list; also logged by start(). */
  fingerprint: string;
  /** The dependencies /readyz checks: the shared database, when there is one, and the signing keys, when fetched from a URL. */
  readiness: ReadinessCheck[];
  /** The pause switch: in the shared database when there is one, so every process sees it; otherwise this process's. */
  pause: PauseSwitch;
  /** Agent memory, when it is turned on. */
  memory: MemoryService | undefined;
  /** Starts the HTTP server and logs the tool-list fingerprint. */
  start(port?: number, host?: string): Promise<{ port: number; url: string }>;
  /** Stops the HTTP server. */
  stop(): Promise<void>;
}

/** The rulebook that ships with the gateway. */
export function defaultRulebookPath(): string {
  return fileURLToPath(new URL("../rulebook/default.json", import.meta.url));
}

/** Wires every step of the pipeline together from one configuration. */
export function createGateway(cfg: GatewayConfig): Gateway {
  const clock = cfg.clock ?? systemClock;
  const logger = cfg.logger ?? new Logger();
  const rulebook = loadRulebook(cfg.rulebookPath ?? defaultRulebookPath());
  const shared = cfg.shared;
  const limits = cfg.limits ?? DEFAULT_LIMITS;
  const limiter: RequestLimiter = shared ? new SharedLimiter(shared.limits, clock, limits) : new Limiter(cfg.limitStore ?? new MemoryLimitStore(), clock, limits);
  const signInLimit = cfg.signInLimit ?? DEFAULT_SIGN_IN_LIMIT;
  const guardFor = (prefix: string): FailedSignInLimiter => shared ? shared.signInGuard(prefix, signInLimit) : new SignInGuard(clock, signInLimit);
  // The head of the audit chain goes to the log stream after every write; the deployment ships that stream to a system the gateway's host cannot edit.
  // With the shared database the audit table is the system of record and auditSink (the JSONL file or stdout) is a copy for the customer's log system.
  const auditStore = shared ? shared.audit : cfg.auditSink;
  const audit = new AuditLog(auditStore, clock, {
    ...(cfg.auditKey ? { key: cfg.auditKey } : {}),
    ...(shared ? { writerLock: shared.auditLock, exportTo: cfg.auditSink, onExportError: (e: unknown) => logger.error("audit_export_failed", { error: describeError(e) }) } : {}),
    onAnchor: cfg.onAuditAnchor ?? ((a) => logger.info("audit_anchor", { records: a.records, head: a.head })),
    onAnchorError: (e) => logger.error("audit_anchor_failed", { error: describeError(e) }),
  });
  const tools = buildTools({ jira: cfg.servicenow instanceof RoutedBackend, memory: cfg.memory !== undefined, knowledge: cfg.knowledge !== undefined });
  const knowledge = cfg.knowledge ? new KnowledgePacks(clock, cfg.knowledge) : undefined;
  const memory = cfg.memory ? new MemoryService({
    store: cfg.memory.store ?? (shared ? new PgNoteStore(shared.db) : new MemoryNoteStore()),
    client: cfg.servicenow, identities: cfg.servicenow, clock,
    ...(cfg.memory.poolTtlSeconds !== undefined ? { poolTtlSeconds: cfg.memory.poolTtlSeconds } : {}),
  }) : undefined;
  const proposals = cfg.proposalStore ?? shared?.proposals ?? new MemoryProposalStore();
  const approval = new ApprovalService({
    store: proposals, audit, rulebook, limiter, identities: cfg.servicenow, client: cfg.servicenow, clock, logger,
    ...(cfg.proposalTtlSeconds !== undefined ? { ttlSeconds: cfg.proposalTtlSeconds } : {}),
    ...(cfg.applyLeaseSeconds !== undefined ? { applyLeaseSeconds: cfg.applyLeaseSeconds } : {}),
    ...(cfg.hooks ? { hooks: cfg.hooks } : {}),
  });
  const idempotency = shared?.idempotency ?? new MemoryIdempotencyStore();
  const pause = new PauseSwitch(shared?.pause ?? new MemoryPauseStore(), audit, clock);
  const pipeline = new Pipeline({
    tools, rulebook, limiter, idempotency, audit, approval, client: cfg.servicenow, identities: cfg.servicenow, logger, clock, pause,
    ...(memory ? { memory } : {}),
    ...(knowledge ? { knowledge } : {}),
    ...(cfg.claimLeaseSeconds !== undefined ? { claimLeaseSeconds: cfg.claimLeaseSeconds } : {}),
  });
  const readiness: ReadinessCheck[] = [
    ...(shared ? [databaseCheck(shared.db)] : []),
    ...(cfg.jwksUrl ? [keysCheck("signing_keys", cfg.jwksUrl, clock, cfg.keysCheck)] : []),
  ];
  const pass = new PassChecker({ issuer: cfg.issuer, resource: cfg.resource, keys: cfg.keys, allowedAgentApps: cfg.allowedAgentApps }, clock);
  const http = new GatewayHttp({
    config: { resource: cfg.resource, issuer: cfg.issuer, ...(cfg.publicBaseUrl ? { publicBaseUrl: cfg.publicBaseUrl } : {}) },
    pass, pipeline, tools, audit, logger, guard: guardFor("mcp"), readiness,
  });
  const fingerprint = toolFingerprint(tools);
  return {
    http, pipeline, approval, proposals, audit, auditStore, rulebook, limiter, approverSignInGuard: guardFor("approver"), shared, servicenow: cfg.servicenow, clock, logger, tools, fingerprint, readiness, pause, memory,
    async start(port = 0, host = "127.0.0.1") {
      logger.info("tool_list_fingerprint", { sha256: fingerprint, tools: tools.map((t) => t.name), rulebook_version: rulebook.version });
      return http.listen(port, host);
    },
    stop: () => http.close(),
  };
}
