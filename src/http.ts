import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AuditLog } from "./audit.js";
import { runWithInbound } from "./identity/inbound.js";
import { describeError, type Logger } from "./log.js";
import { buildMcpServer } from "./mcp.js";
import { type ReadinessCheck, readinessReport } from "./readiness.js";
import { bearerFrom, type PassChecker, type PassFailure } from "./passcheck.js";
import type { Pipeline } from "./pipeline.js";
import { type FailedSignInLimiter, sourceLabel, type WindowSummary } from "./signinguard.js";
import { SCOPE_READ, SCOPE_WRITE, type ToolDef } from "./tools.js";
import type { CallerIdentity } from "./types.js";

export interface HttpConfig {
  /** This gateway's resource id; also the `resource` in the protected resource metadata. */
  resource: string;
  /** The sign-in server clients should use. */
  issuer: string;
  /** Public base URL used in WWW-Authenticate. Defaults to the listening address. */
  publicBaseUrl?: string;
}

export interface HttpDeps {
  config: HttpConfig;
  pass: PassChecker;
  pipeline: Pipeline;
  tools: ToolDef[];
  audit: AuditLog;
  logger: Logger;
  /** Limits failed sign-ins per source. */
  guard: FailedSignInLimiter;
  /** What /readyz checks. Defaults to nothing (always ready). */
  readiness?: ReadinessCheck[];
}

const DESCRIPTIONS: Record<PassFailure, string> = {
  missing_token: "",
  malformed_token: "The token could not be read.",
  bad_signature: "The token signature is not valid.",
  bad_algorithm: "The token signing algorithm is not accepted.",
  wrong_issuer: "The token was issued by an issuer this gateway does not trust.",
  wrong_audience: "The token was not issued for this gateway.",
  expired: "The token has expired.",
  not_yet_valid: "The token is not valid yet.",
  missing_subject: "The token does not name a person.",
  no_agent_app: "The token does not name the agent application.",
  unknown_agent_app: "This agent application is not on the allowed list.",
  keys_unavailable: "",
};

/** What a caller is told while the sign-in server's signing keys cannot be fetched. */
const KEYS_UNAVAILABLE = "The sign-in server cannot be reached to check tokens right now. Your token was not judged and nothing was done. Try again shortly.";

const MAX_BODY = 1024 * 1024;

/** The HTTP front door: protected resource metadata, the pass check on every request, scope checks, then MCP. */
export class GatewayHttp {
  private server: HttpServer | undefined;
  private baseUrl: string | undefined;
  private sweeper: NodeJS.Timeout | undefined;

  constructor(private readonly deps: HttpDeps) {}

  /** Starts listening (port 0 picks a free one) and returns the base URL. */
  async listen(port = 0, host = "127.0.0.1"): Promise<{ port: number; url: string }> {
    const server = createServer((req, res) => { void this.handle(req, res); });
    this.server = server;
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
    const addr = server.address() as AddressInfo;
    this.baseUrl = this.deps.config.publicBaseUrl ?? `http://${host}:${addr.port}`;
    // Close out finished windows even when no further failed sign-in arrives to trigger it.
    this.sweeper = setInterval(() => { void this.sweepNow(); }, 15_000);
    this.sweeper.unref();
    return { port: addr.port, url: `http://${host}:${addr.port}` };
  }

  /** Stops listening and drops open connections. */
  async close(): Promise<void> {
    const s = this.server;
    if (!s) return;
    this.server = undefined;
    if (this.sweeper) { clearInterval(this.sweeper); this.sweeper = undefined; }
    await this.auditSummaries(await this.deps.guard.drain());
    await new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections(); });
  }

  /** The URL of the protected resource metadata document. */
  get metadataUrl(): string {
    return `${this.baseUrl ?? ""}/.well-known/oauth-protected-resource`;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const d = this.deps;
    try {
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") {
        if (req.method !== "GET") return send(res, 405, { error: "method_not_allowed" }, { Allow: "GET" });
        return send(res, 200, {
          resource: d.config.resource,
          authorization_servers: [d.config.issuer],
          scopes_supported: [SCOPE_READ, SCOPE_WRITE],
          bearer_methods_supported: ["header"],
          resource_name: "Agent Access Gateway for ServiceNow",
        });
      }
      if (path === "/healthz" || path === "/readyz") {
        if (req.method !== "GET") return send(res, 405, { error: "method_not_allowed" }, { Allow: "GET" });
        // Liveness says only that this process answers; it checks no dependency, so a dependency outage never restarts it.
        if (path === "/healthz") return send(res, 200, { status: "ok" });
        const r = await readinessReport(d.readiness ?? []);
        return send(res, r.ready ? 200 : 503, { status: r.ready ? "ready" : "not_ready", checks: r.checks });
      }
      if (path !== "/mcp") return send(res, 404, { error: "not_found" });

      const requestId = randomUUID().replaceAll("-", "").slice(0, 16);
      // Take the raw token off the request before anything else can log, audit or forward the request object.
      const inbound = bearerFrom(takeAuthorization(req));
      const pass = await d.pass.verify(inbound);
      if (!pass.ok && pass.status === 503) {
        // The sign-in server's keys cannot be fetched, so no token can be judged. This is not the caller's failure: it is
        // not counted toward the address's failed sign-in limit, and the answer says what is wrong.
        d.logger.error("signin_keys_unavailable", { requestId });
        await this.auditSignin(requestId, null, "pass.keys_unavailable");
        return send(res, 503, { error: "temporarily_unavailable", error_description: KEYS_UNAVAILABLE }, { "Retry-After": "30" });
      }
      if (!pass.ok) {
        const source = req.socket.remoteAddress ?? "unknown";
        await this.auditSummaries(await d.guard.sweep());
        const verdict = await d.guard.recordFailure(source);
        if (verdict.kind === "within") {
          await this.auditSignin(requestId, pass.subject, `pass.${pass.failure}`);
        } else if (verdict.kind === "first_over") {
          await this.auditSignin(requestId, pass.subject, "signin.rate_limited", `${sourceLabel(source)}.limit_started`);
        }
        if (verdict.kind !== "within") {
          return send(res, 429, { error: "too_many_requests", error_description: `Too many failed sign-ins from this address. Try again in ${verdict.retryAfterSeconds} seconds.` }, { "Retry-After": String(verdict.retryAfterSeconds) });
        }
        const desc = DESCRIPTIONS[pass.failure];
        const challenge = pass.failure === "missing_token"
          ? `Bearer resource_metadata="${this.metadataUrl}"`
          : `Bearer error="invalid_token", error_description="${desc}", resource_metadata="${this.metadataUrl}"`;
        return send(res, 401, { error: pass.failure === "missing_token" ? "unauthorized" : "invalid_token", error_description: desc || "A bearer token is required." }, { "WWW-Authenticate": challenge });
      }
      const caller = pass.identity;

      if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });

      let body: unknown;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        await this.auditDeny(requestId, caller, null, "input.malformed_request");
        return send(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null });
      }

      const missing = this.missingScope(caller, body);
      if (missing) {
        await this.auditDeny(requestId, caller, missing.tool, "pass.insufficient_scope", missing.scope);
        return send(res, 403, { error: "insufficient_scope", error_description: `The token needs the ${missing.scope} scope.` }, {
          "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${missing.scope}", resource_metadata="${this.metadataUrl}"`,
        });
      }

      const mcp = buildMcpServer(d.pipeline, d.tools, caller, requestId);
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      res.on("close", () => { void transport.close(); void mcp.close(); });
      // The verified token is held only inside this request's opaque context, for the identity provider to use.
      await runWithInbound(caller.subject, inbound!, async () => {
        await mcp.connect(transport);
        await transport.handleRequest(req, res, body);
      });
    } catch (e) {
      d.logger.error("http_failed", { error: describeError(e) });
      if (!res.headersSent) send(res, 500, { error: "server_error" });
    }
  }

  /** Finds the scope a request needs that the caller lacks, if any. */
  private missingScope(caller: CallerIdentity, body: unknown): { scope: string; tool: string | null } | undefined {
    if (!caller.scopes.includes(SCOPE_READ)) return { scope: SCOPE_READ, tool: null };
    const messages = Array.isArray(body) ? body : [body];
    for (const m of messages) {
      const msg = m as { method?: unknown; params?: { name?: unknown } };
      if (msg?.method !== "tools/call" || typeof msg.params?.name !== "string") continue;
      const tool = this.deps.tools.find((t) => t.name === msg.params!.name);
      if (tool?.kind === "write" && !caller.scopes.includes(SCOPE_WRITE)) return { scope: SCOPE_WRITE, tool: tool.name };
    }
    return undefined;
  }

  private async auditSignin(requestId: string, subject: string | null, ruleId: string, detail?: string): Promise<void> {
    try {
      await this.deps.audit.record({ stage: "signin", requestId, subject, tool: null, verdict: "deny", ruleId, ...(detail ? { detail } : {}) });
    } catch (e) {
      this.deps.logger.error("audit_unavailable", { requestId, error: describeError(e) });
    }
  }

  /** Closes finished windows and audits their summaries, logging rather than throwing when the store cannot be reached. */
  private async sweepNow(): Promise<void> {
    try { await this.auditSummaries(await this.deps.guard.sweep()); } catch (e) { this.deps.logger.error("signin_sweep_failed", { error: describeError(e) }); }
  }

  /** Writes one audit line per closed window that refused requests without recording each one. */
  private async auditSummaries(summaries: WindowSummary[]): Promise<void> {
    for (const s of summaries) await this.auditSignin(`summary_${randomUUID().replaceAll("-", "").slice(0, 8)}`, null, "signin.rate_limited.summary", `${s.source}.suppressed_${s.suppressed}`);
  }

  private async auditDeny(requestId: string, caller: CallerIdentity, tool: string | null, ruleId: string, detail?: string): Promise<void> {
    try {
      await this.deps.audit.record({ stage: "decision", requestId, subject: caller.subject, agentApp: caller.agentApp, tool, verdict: "deny", ruleId, ...(detail ? { detail } : {}) });
    } catch (e) {
      this.deps.logger.error("audit_unavailable", { requestId, error: describeError(e) });
    }
  }
}

/** Returns the Authorization header value and removes it from headers, headersDistinct and rawHeaders (overwriting there, since its pair layout must stay). */
export function takeAuthorization(req: IncomingMessage): string | undefined {
  const value = req.headers.authorization;
  // Build the distinct view first: Node derives it from rawHeaders, which must keep its pair layout.
  delete req.headersDistinct.authorization;
  const raw = req.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if ((raw[i] ?? "").toLowerCase() === "authorization") raw[i + 1] = "[removed]";
  }
  delete req.headers.authorization;
  return value;
}

/** Reads a request body as text, refusing anything over one megabyte. */
async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const b = c as Buffer;
    size += b.length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Sends a JSON response. */
function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}
