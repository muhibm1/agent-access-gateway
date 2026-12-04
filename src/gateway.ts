import { fileURLToPath } from "node:url";
import type { JWTVerifyGetKey } from "jose";
import { ApprovalService, type ApprovalHooks, MemoryProposalStore, type ProposalStore } from "./approval.js";
import { type AuditAnchor, AuditLog, type AuditSink } from "./audit.js";
import { type Clock, systemClock } from "./clock.js";
import { GatewayHttp } from "./http.js";
import { DEFAULT_LIMITS, type LimitConfig, Limiter, type LimitStore, MemoryLimitStore } from "./limits.js";
import { describeError, Logger } from "./log.js";
import { PassChecker } from "./passcheck.js";
import { Pipeline } from "./pipeline.js";
import { loadRulebook, type Rulebook } from "./rulebook.js";
import { DEFAULT_SIGN_IN_LIMIT, type SignInLimit, SignInGuard } from "./signinguard.js";
import type { DownstreamIdentity, ServiceNowClient } from "./servicenow/client.js";
import { buildTools, toolFingerprint, type ToolDef } from "./tools.js";

export interface GatewayConfig {
  issuer: string;
  /** This gateway's resource id; tokens must be issued for exactly this audience. */
  resource: string;
  allowedAgentApps: string[];
  keys: JWTVerifyGetKey;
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
}

export interface Gateway {
  http: GatewayHttp;
  pipeline: Pipeline;
  approval: ApprovalService;
  /** The proposal store, exposed so tests can simulate tampering with stored data. */
  proposals: ProposalStore;
  audit: AuditLog;
  rulebook: Rulebook;
  limiter: Limiter;
  /** The system of record the gateway acts in, shared with the approval page for the approver's read check. */
  servicenow: ServiceNowClient & DownstreamIdentity;
  clock: Clock;
  logger: Logger;
  tools: ToolDef[];
  /** SHA-256 over the tool list; also logged by start(). */
  fingerprint: string;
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
  const limiter = new Limiter(cfg.limitStore ?? new MemoryLimitStore(), clock, cfg.limits ?? DEFAULT_LIMITS);
  // The head of the audit chain goes to the log stream after every write; the deployment ships that stream to a system the gateway's host cannot edit.
  const audit = new AuditLog(cfg.auditSink, clock, {
    ...(cfg.auditKey ? { key: cfg.auditKey } : {}),
    onAnchor: cfg.onAuditAnchor ?? ((a) => logger.info("audit_anchor", { records: a.records, head: a.head })),
    onAnchorError: (e) => logger.error("audit_anchor_failed", { error: describeError(e) }),
  });
  const tools = buildTools();
  const proposals = cfg.proposalStore ?? new MemoryProposalStore();
  const approval = new ApprovalService({
    store: proposals, audit, rulebook, limiter, identities: cfg.servicenow, client: cfg.servicenow, clock, logger,
    ...(cfg.proposalTtlSeconds !== undefined ? { ttlSeconds: cfg.proposalTtlSeconds } : {}),
    ...(cfg.hooks ? { hooks: cfg.hooks } : {}),
  });
  const pipeline = new Pipeline({ tools, rulebook, limiter, audit, approval, client: cfg.servicenow, identities: cfg.servicenow, logger });
  const pass = new PassChecker({ issuer: cfg.issuer, resource: cfg.resource, keys: cfg.keys, allowedAgentApps: cfg.allowedAgentApps }, clock);
  const http = new GatewayHttp({
    config: { resource: cfg.resource, issuer: cfg.issuer, ...(cfg.publicBaseUrl ? { publicBaseUrl: cfg.publicBaseUrl } : {}) },
    pass, pipeline, tools, audit, logger, guard: new SignInGuard(clock, cfg.signInLimit ?? DEFAULT_SIGN_IN_LIMIT),
  });
  const fingerprint = toolFingerprint(tools);
  return {
    http, pipeline, approval, proposals, audit, rulebook, limiter, servicenow: cfg.servicenow, clock, logger, tools, fingerprint,
    async start(port = 0, host = "127.0.0.1") {
      logger.info("tool_list_fingerprint", { sha256: fingerprint, tools: tools.map((t) => t.name), rulebook_version: rulebook.version });
      return http.listen(port, host);
    },
    stop: () => http.close(),
  };
}
