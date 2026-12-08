import type { PauseSwitch } from "../pause.js";
import { databaseCheck, keysCheck, type KeysCheckOptions, type ReadinessCheck, readinessReport } from "../readiness.js";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { type ApprovalOutcome, type ApprovalService, type Proposal, proposalHash } from "../approval.js";
import type { AuditInput, AuditLog } from "../audit.js";
import type { Clock } from "../clock.js";
import type { Gateway } from "../gateway.js";
import { takeAuthorization } from "../http.js";
import { describeError, type Logger } from "../log.js";
import type { Rulebook } from "../rulebook.js";
import type { DownstreamIdentity, ServiceNowClient } from "../servicenow/client.js";
import { type FailedSignInLimiter, SignInGuard, type SignInLimit, sourceLabel, type WindowSummary } from "../signinguard.js";
import { sha256 } from "../util.js";
import { continuePage, detailPage, escapeHtml, type ListItem, listPage, messagePage, STYLESHEET } from "./html.js";
import { OidcClient, type OidcConfig, pkcePair, randomToken, sameText, SignInError } from "./oidc.js";
import { type ApproverSession, DEFAULT_MAX_PENDING_LOGINS, type PendingLoginBackend, PendingLogins, type SessionBackend, SessionStore } from "./sessions.js";

export interface ApproverHttpConfig {
  /** The identity provider settings; the redirect URI is this listener's public URL plus /callback. */
  oidc: Omit<OidcConfig, "redirectUri">;
  /** The public base URL of this listener (https in a deployment). Defaults to the listening address. */
  publicUrl?: string;
  /** Marks cookies Secure and sends Strict-Transport-Security. Only local tests over plain http turn it off. */
  secureCookies: boolean;
  /** An approve needs a sign-in at the provider no older than this, in seconds. Defaults to 600. */
  reauthSeconds?: number;
  /** A session unused for this long ends, in seconds. Defaults to 900. */
  idleSeconds?: number;
  /** A session ends this long after sign-in, in seconds. Defaults to 28800. */
  absoluteSeconds?: number;
  /**
   * Viewing the list or a proposal asks the identity provider for the approver's groups again once the last answer
   * (at sign-in or a later re-check) is older than this, in seconds. Defaults to 60. Approving always asks.
   */
  groupsRecheckSeconds?: number;
  /** The identity provider's JWKS address, checked by /readyz. Without it that check is left out. */
  jwksUrl?: string;
  /** How /readyz checks the provider's signing keys. */
  keysCheck?: KeysCheckOptions;
  /** How many sign-ins one network address may start per window. Defaults to 30 per 60 seconds. */
  loginStartLimit?: SignInLimit;
  /** The most sign-ins in progress kept at once, across every page process. Defaults to 10000. */
  maxPendingLogins?: number;
}

/** The default allowance of sign-ins one address may start: generous enough for an office behind one address. */
export const DEFAULT_LOGIN_START_LIMIT: SignInLimit = { maxFailures: 30, windowSeconds: 60 };

export interface ApproverHttpDeps {
  config: ApproverHttpConfig;
  approval: ApprovalService;
  rulebook: Rulebook;
  /** The system of record and how to act as a person in it: the approver's read check runs here, as the approver. */
  servicenow: ServiceNowClient & DownstreamIdentity;
  audit: AuditLog;
  clock: Clock;
  logger: Logger;
  /** Counts failed sign-ins per source, the same limiter the MCP endpoint uses. */
  guard: FailedSignInLimiter;
  /** Where sessions are kept; this process's memory unless the shared database is given. */
  sessionBackend?: SessionBackend;
  /** Where sign-ins in progress are kept; this process's memory unless the shared database is given. */
  loginBackend?: PendingLoginBackend;
  /** What /readyz checks. Defaults to nothing (always ready). */
  readiness?: ReadinessCheck[];
  /** The pause switch; while paused every approve and reject is refused. */
  pause?: PauseSwitch;
  /** Counts sign-ins started per source (/login is open to anyone); this process's memory unless given. */
  loginGuard?: FailedSignInLimiter;
}

const CSP = "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const MAX_FORM = 8 * 1024;
const PROPOSAL_ID = /^prp_[0-9a-f]{12}$/;
const RETURN_PATH = /^\/proposals(\/prp_[0-9a-f]{12})?$/;

/** Why a signed-in approver may not see or decide a proposal. */
type Hidden = "not_found" | "self_approval" | "not_an_approver" | "approver_cannot_read";

/**
 * The approval page: a listener of its own, separate from the MCP endpoint. Approvers sign in with the company
 * identity provider (authorization code flow with PKCE); the browser holds only a random session id in a strict,
 * HttpOnly cookie. Bearer tokens are refused here, and this listener's cookie means nothing to the MCP endpoint.
 * Every page is rendered on the server, escaped, with no script at all.
 */
export class ApproverHttp {
  private server: HttpServer | undefined;
  private oidc: OidcClient | undefined;
  readonly sessions: SessionStore;
  private readonly logins: PendingLogins;
  private readonly sessionCookie: string;
  private readonly loginCookie: string;
  private readonly loginGuard: FailedSignInLimiter;
  /** When this process last logged that the store of sign-ins in progress was full, so a flood logs once a minute. */
  private fullLoggedAt = -Infinity;

  constructor(private readonly deps: ApproverHttpDeps) {
    const c = deps.config;
    this.sessions = new SessionStore(deps.clock, { idleSeconds: c.idleSeconds ?? 900, absoluteSeconds: c.absoluteSeconds ?? 28_800 }, deps.sessionBackend);
    this.logins = new PendingLogins(deps.clock, 600, deps.loginBackend, c.maxPendingLogins);
    this.loginGuard = deps.loginGuard ?? new SignInGuard(deps.clock, c.loginStartLimit ?? DEFAULT_LOGIN_START_LIMIT);
    // The __Host- prefix makes the browser refuse the cookie unless it is Secure, host-only and for path /.
    this.sessionCookie = c.secureCookies ? "__Host-aag_approver" : "aag_approver";
    this.loginCookie = c.secureCookies ? "__Host-aag_login" : "aag_login";
  }

  /** Starts listening (port 0 picks a free one) and returns the base URL. */
  async listen(port = 0, host = "127.0.0.1"): Promise<{ port: number; url: string }> {
    const server = createServer((req, res) => { void this.handle(req, res); });
    this.server = server;
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
    const addr = server.address() as AddressInfo;
    const url = `http://${host}:${addr.port}`;
    const base = (this.deps.config.publicUrl ?? url).replace(/\/+$/, "");
    this.oidc = new OidcClient({ ...this.deps.config.oidc, redirectUri: `${base}/callback` }, this.deps.clock);
    return { port: addr.port, url };
  }

  /** Stops listening, summarises any open failed sign-in windows, and drops open connections. */
  async close(): Promise<void> {
    const s = this.server;
    if (!s) return;
    this.server = undefined;
    try { await this.auditSummaries(await this.deps.guard.drain()); } catch (e) { this.deps.logger.error("signin_drain_failed", { error: describeError(e) }); }
    await new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections(); });
  }

  private get reauthSeconds(): number {
    return this.deps.config.reauthSeconds ?? 600;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestId = randomUUID().replaceAll("-", "").slice(0, 16);
    try {
      const url = new URL(req.url ?? "/", "http://approver.invalid");
      const path = url.pathname;
      const method = req.method ?? "GET";

      // This listener takes only its own session cookie. A bearer token (an MCP access token or anything else) is refused outright, scrubbed first, and counted as a failed sign-in.
      if (req.headers.authorization !== undefined) {
        takeAuthorization(req);
        return await this.signInFailed(req, res, requestId, "approver.bearer_refused", messagePage("Not accepted here", "This page does not accept bearer tokens. Sign in with your company account instead."));
      }

      if (path === "/healthz" || path === "/readyz") {
        if (method !== "GET") return this.raw(res, 405, "application/json", JSON.stringify({ error: "method_not_allowed" }), { Allow: "GET" });
        // Liveness checks no dependency; readiness checks the database and the provider's signing keys.
        if (path === "/healthz") return this.raw(res, 200, "application/json", JSON.stringify({ status: "ok" }), { "Cache-Control": "no-store" });
        const r = await readinessReport(this.deps.readiness ?? []);
        return this.raw(res, r.ready ? 200 : 503, "application/json", JSON.stringify({ status: r.ready ? "ready" : "not_ready", checks: r.checks }), { "Cache-Control": "no-store" });
      }
      if (path === "/assets/style.css" && method === "GET") {
        return this.raw(res, 200, "text/css; charset=utf-8", STYLESHEET, { "Cache-Control": "public, max-age=3600" });
      }
      if (path === "/login" && method === "GET") return await this.login(req, res, url, requestId);
      if (path === "/callback" && method === "GET") return await this.callback(req, res, url, requestId);

      const found = await this.sessions.lookup(this.cookie(req, this.sessionCookie));
      if (found.state === "expired") {
        await this.record({ stage: "signin", requestId, subject: found.session.subject, verdict: "deny", ruleId: `approver.session_expired.${found.reason}`, tool: "approver", detail: `sid.${found.session.hash.slice(0, 24)}` });
      }
      if (found.state !== "ok") {
        const clear = { "Set-Cookie": this.clearCookie(this.sessionCookie) };
        if (method === "GET" && (path === "/" || RETURN_PATH.test(path))) {
          return this.redirect(res, `/login?return=${encodeURIComponent(path === "/" ? "/proposals" : path)}`, clear);
        }
        return this.page(res, 401, messagePage("Signed out", "Your session has ended. Sign in again.", undefined, { href: "/login", text: "Sign in" }), clear);
      }
      const session = found.session;

      if (method === "GET") {
        if (path === "/") return this.redirect(res, "/proposals");
        const m = /^\/proposals\/([^/]+)$/.exec(path);
        if (path === "/proposals" || m) {
          // The groups behind what a person may see are confirmed with the identity provider, as at approve.
          const back = path === "/proposals" ? "/proposals" : `/proposals/${m![1]!}`;
          if (!(await this.recheckGroups(session, requestId, back, res))) return;
          if (m) return await this.detail(res, session, m[1]!, requestId);
          return await this.list(res, session);
        }
        return this.page(res, 404, messagePage("Not found", "There is no such page.", session));
      }
      if (method !== "POST") return this.page(res, 405, messagePage("Not allowed", "That method is not allowed here.", session), { Allow: "GET, POST" });

      const form = await this.readForm(req);
      if (!form) return this.page(res, 400, messagePage("Bad request", "The form could not be read.", session));
      const csrf = form.get("csrf") ?? "";
      if (!csrf || !sameText(csrf, session.csrf)) {
        await this.record({ stage: "decision", requestId, subject: session.subject, verdict: "deny", ruleId: "approver.csrf_failed", tool: "approver", detail: `sid.${session.hash.slice(0, 24)}` });
        return this.page(res, 403, messagePage("Refused", "The form was not accepted. Reload the page and try again.", session));
      }
      if (path === "/logout") return await this.logout(res, session, requestId);
      const m = /^\/proposals\/([^/]+)\/(approve|reject)$/.exec(path);
      if (m) return await this.decide(res, session, m[1]!, m[2] as "approve" | "reject", form.get("hash") ?? "", requestId);
      return this.page(res, 404, messagePage("Not found", "There is no such page.", session));
    } catch (e) {
      this.deps.logger.error("approver_http_failed", { requestId, error: describeError(e) });
      if (!res.headersSent) this.page(res, 500, messagePage("Something went wrong", "The request could not be completed. Nothing was approved."));
    }
  }

  /**
   * Counts a failed sign-in from the request's source and answers it. Within the allowance each failure is audited
   * under its own rule; past it the source gets 429, the first refusal is audited once and the rest are summarised later.
   */
  private async signInFailed(req: IncomingMessage, res: ServerResponse, requestId: string, ruleId: string, html: string, extra: Record<string, string> = {}): Promise<void> {
    const source = req.socket.remoteAddress ?? "unknown";
    await this.auditSummaries(await this.deps.guard.sweep());
    const verdict = await this.deps.guard.recordFailure(source);
    if (verdict.kind === "within") {
      await this.record({ stage: "signin", requestId, verdict: "deny", ruleId, tool: "approver" });
      return this.page(res, 401, html, extra);
    }
    if (verdict.kind === "first_over") await this.record({ stage: "signin", requestId, verdict: "deny", ruleId: "approver.signin.rate_limited", tool: "approver", detail: `${sourceLabel(source)}.limit_started` });
    this.page(res, 429, messagePage("Too many attempts", `Too many failed sign-ins from this address. Try again in ${verdict.retryAfterSeconds} seconds.`), { ...extra, "Retry-After": String(verdict.retryAfterSeconds) });
  }

  /** Writes one audit line per closed window that refused sign-ins without recording each one. */
  private async auditSummaries(summaries: WindowSummary[]): Promise<void> {
    for (const s of summaries) await this.record({ stage: "signin", requestId: `summary_${randomUUID().replaceAll("-", "").slice(0, 8)}`, verdict: "deny", ruleId: "approver.signin.rate_limited.summary", tool: "approver", detail: `${s.source}.suppressed_${s.suppressed}` });
  }

  /** Starts a sign-in: remembers the PKCE verifier, nonce and state, binds them to this browser, and sends it to the provider. */
  private async login(req: IncomingMessage, res: ServerResponse, url: URL, requestId: string): Promise<void> {
    // Anyone may ask to sign in, and each start keeps a row until it finishes or expires: limit starts per address,
    // and cap how many are kept at once across every address.
    const source = req.socket.remoteAddress ?? "unknown";
    await this.loginGuard.sweep();
    const verdict = await this.loginGuard.recordFailure(source);
    if (verdict.kind !== "within") {
      if (verdict.kind === "first_over") await this.record({ stage: "signin", requestId, verdict: "deny", ruleId: "approver.login.rate_limited", tool: "approver", detail: `${sourceLabel(source)}.limit_started` });
      return this.page(res, 429, messagePage("Too many sign-ins", `Too many sign-ins were started from this address. Try again in ${verdict.retryAfterSeconds} seconds.`), { "Retry-After": String(verdict.retryAfterSeconds) });
    }
    const wanted = url.searchParams.get("return") ?? "";
    const returnTo = RETURN_PATH.test(wanted) ? wanted : "/proposals";
    const reauth = url.searchParams.get("reauth") === "1";
    const { verifier, challenge } = pkcePair();
    const nonce = randomToken(24);
    const binding = randomToken(24);
    const maxAgeSeconds = reauth ? 0 : this.reauthSeconds;
    const state = await this.logins.add({ verifier, nonce, bindingHash: sha256(binding), returnTo, maxAgeSeconds });
    if (state === undefined) {
      const now = this.deps.clock.now();
      if (now - this.fullLoggedAt >= 60_000) { this.fullLoggedAt = now; this.deps.logger.error("pending_logins_full", { maxPendingLogins: this.deps.config.maxPendingLogins ?? DEFAULT_MAX_PENDING_LOGINS }); }
      return this.page(res, 503, messagePage("Sign-in busy", "Too many sign-ins are in progress right now. Nothing was changed. Try again shortly."), { "Retry-After": "60" });
    }
    const location = this.oidc!.authorizationUrl({ state, nonce, challenge, maxAgeSeconds, forceLogin: reauth });
    // Lax, not Strict: the provider sends the browser back from another site, and a Strict cookie would not come with it.
    this.redirect(res, location, { "Set-Cookie": this.cookieHeader(this.loginCookie, binding, { sameSite: "Lax", maxAge: 600 }) });
  }

  /** Finishes a sign-in: checks state and the browser binding, redeems the code with the verifier, verifies the ID token, and starts a session. */
  private async callback(req: IncomingMessage, res: ServerResponse, url: URL, requestId: string): Promise<void> {
    const clearLogin = this.clearCookie(this.loginCookie);
    const fail = (code: string): Promise<void> => this.signInFailed(req, res, requestId, `approver.signin.${code}`,
      messagePage("Sign-in failed", "The sign-in could not be completed. Nothing was changed.", undefined, { href: "/login", text: "Try again" }), { "Set-Cookie": clearLogin });
    const state = url.searchParams.get("state");
    const taken = state ? await this.logins.take(state) : undefined;
    if (!taken) return fail("bad_state");
    const binding = this.cookie(req, this.loginCookie);
    if (!binding || !sameText(sha256(binding), taken.login.bindingHash)) return fail("bad_state");
    if (taken.expired) return fail("login_expired");
    if (url.searchParams.has("error")) return fail("provider_error");
    const code = url.searchParams.get("code");
    if (!code) return fail("missing_code");
    let who;
    let accessToken: string | undefined;
    try {
      const redeemed = await this.oidc!.redeem(code, taken.login.verifier);
      accessToken = redeemed.accessToken;
      who = await this.oidc!.verifyIdToken(redeemed.idToken, { nonce: taken.login.nonce, maxAgeSeconds: taken.login.maxAgeSeconds });
    } catch (e) {
      if (e instanceof SignInError && e.code === "provider_unavailable") {
        // The provider or its signing keys cannot be reached: not the person's failure, so it is not counted against the address.
        await this.record({ stage: "signin", requestId, verdict: "deny", ruleId: "approver.signin.provider_unavailable", tool: "approver" });
        return this.page(res, 503, messagePage("Sign-in unavailable", "The company sign-in server cannot be reached right now. Nothing was changed. Try again shortly.", undefined, { href: "/login", text: "Try again" }), { "Set-Cookie": clearLogin, "Retry-After": "30" });
      }
      if (e instanceof SignInError) return fail(e.code);
      throw e;
    }
    // A new sign-in always gets a new session id; any session this browser had is ended.
    const old = await this.sessions.lookup(this.cookie(req, this.sessionCookie));
    if (old.state === "ok") await this.sessions.destroy(old.session.hash);
    const { session, cookieValue } = await this.sessions.create(who, accessToken);
    const ok = await this.record({ stage: "signin", requestId, subject: session.subject, verdict: "allow", ruleId: "approver.signin", tool: "approver", detail: authDetail(session) });
    if (!ok) {
      await this.sessions.destroy(session.hash);
      return this.page(res, 503, messagePage("Unavailable", "The sign-in could not be recorded, so it was not accepted."), { "Set-Cookie": clearLogin });
    }
    const maxAge = this.deps.config.absoluteSeconds ?? 28_800;
    res.setHeader("Set-Cookie", [this.cookieHeader(this.sessionCookie, cookieValue, { sameSite: "Strict", maxAge }), clearLogin]);
    this.raw(res, 200, "text/html; charset=utf-8", continuePage(taken.login.returnTo));
  }

  /**
   * Asks the identity provider for the approver's groups when the last answer is older than the re-check window, and
   * keeps the new answer on the session. When the provider cannot answer, shows a refusal and returns false.
   */
  private async recheckGroups(s: ApproverSession, requestId: string, back: string, res: ServerResponse): Promise<boolean> {
    const windowMs = (this.deps.config.groupsRecheckSeconds ?? 60) * 1000;
    if (this.deps.clock.now() - s.groupsCheckedAt <= windowMs) return true;
    const groups = await this.currentGroups(s);
    if (groups) {
      await this.sessions.updateGroups(s, groups);
      return true;
    }
    await this.record({ stage: "approval", requestId, subject: null, tool: "approver", approver: s.subject, verdict: "deny", ruleId: "approver.view.groups_unverified", detail: authDetail(s) });
    this.page(res, 401, messagePage("Not shown", "Your current groups could not be checked. Confirm your sign-in to see proposals.", s, { href: `/login?return=${encodeURIComponent(back)}&reauth=1`, text: "Confirm your sign-in" }));
    return false;
  }

  /** The approver's groups as the identity provider reports them now, or undefined when it cannot say. */
  private async currentGroups(s: ApproverSession): Promise<string[] | undefined> {
    const token = this.sessions.accessToken(s);
    if (!token) return undefined;
    try { return await this.oidc!.currentGroups(token, s.subject); } catch { return undefined; }
  }

  /** Shows the proposals this approver may decide: pending, unexpired, not their own, approver group held, record readable as them. */
  private async list(res: ServerResponse, s: ApproverSession): Promise<void> {
    const now = this.deps.clock.now();
    const items: ListItem[] = [];
    const all = await this.deps.approval.loadAll();
    for (const p of all.filter((x) => x.status === "pending" && x.expiresAt >= now).sort((a, b) => a.createdAt - b.createdAt)) {
      const seen = await this.visible(s, p);
      if (seen.ok) items.push({ proposal: p, number: seen.record.number });
    }
    this.page(res, 200, listPage(items, s, now));
  }

  /** Shows one proposal, audited; anything this approver may not see looks exactly like a missing proposal. */
  private async detail(res: ServerResponse, s: ApproverSession, id: string, requestId: string): Promise<void> {
    const p = PROPOSAL_ID.test(id) ? await this.deps.approval.load(id) : undefined;
    const seen = p && p.status === "pending" ? await this.visible(s, p) : { ok: false as const, reason: "not_found" as Hidden };
    if (!seen.ok || !p) {
      await this.record({ ...this.about(p, s, requestId), stage: "approval", verdict: "deny", ruleId: `approver.view.${seen.ok ? "not_found" : seen.reason}`, proposalId: id });
      return this.page(res, 404, messagePage("Not found", "There is no such proposal waiting for you.", s, { href: "/proposals", text: "Back to the list" }));
    }
    const ok = await this.record({ ...this.about(p, s, requestId), stage: "approval", verdict: "allow", ruleId: "approver.view", detail: authDetail(s) });
    if (!ok) return this.page(res, 503, messagePage("Unavailable", "The audit log is unavailable, so the proposal is not shown.", s));
    this.page(res, 200, detailPage(p, seen.record, s, this.deps.clock.now()));
  }

  /**
   * Approves or rejects, after the CSRF check (already done), the visibility check and the hash shown on the page.
   * Approving also needs a recent sign-in, and the approver's groups are asked of the identity provider again, now.
   */
  private async decide(res: ServerResponse, s: ApproverSession, id: string, verb: "approve" | "reject", hash: string, requestId: string): Promise<void> {
    const p = PROPOSAL_ID.test(id) ? await this.deps.approval.load(id) : undefined;
    const back = { href: "/proposals", text: "Back to the list" };
    const reauthLink = { href: `/login?return=${encodeURIComponent(`/proposals/${id}`)}&reauth=1`, text: "Confirm your sign-in" };
    const refuse = async (status: number, rule: string, message: string, link = back): Promise<void> => {
      await this.record({ ...this.about(p, s, requestId), stage: "approval", verdict: "deny", ruleId: `approver.${verb}.${rule}`, proposalId: id, detail: authDetail(s) });
      this.page(res, status, messagePage(verb === "approve" ? "Not approved" : "Not rejected", message, s, link));
    };
    if (this.deps.pause && (await this.deps.pause.state()).paused) {
      return refuse(503, "paused", "The gateway is paused by its operators, so no decisions are being taken. Nothing was changed. Try again later.");
    }
    if (!p) return refuse(404, "not_found", "There is no such proposal waiting for you.");
    // Visibility first: a proposal this person may not see looks like a missing one, whatever state it is in.
    const seen = await this.visible(s, p);
    if (!seen.ok) return refuse(404, seen.reason, "There is no such proposal waiting for you.");
    if (p.status !== "pending") return refuse(409, "not_pending", "This proposal has already been decided.");
    // The decision is bound to exactly what the page showed: a proposal that changed since then is refused.
    if (!hash || !sameText(hash, p.hash) || proposalHash(p) !== p.hash) {
      return refuse(409, "stale_hash", "This proposal changed after the page was shown. Look at it again before deciding.", { href: `/proposals/${p.id}`, text: "Show the proposal again" });
    }
    let groups = s.groups;
    if (verb === "approve") {
      if (this.deps.clock.now() / 1000 - s.authTime > this.reauthSeconds) {
        return refuse(401, "reauth_required", "Approving needs a recent sign-in. Confirm your sign-in with the company identity provider, then approve again.", reauthLink);
      }
      // Group membership can change after sign-in: ask the provider again, and refuse when it cannot say.
      const fresh = await this.currentGroups(s);
      if (!fresh) return refuse(401, "groups_unverified", "Your current groups could not be checked. Confirm your sign-in, then approve again.", reauthLink);
      groups = fresh;
      await this.sessions.updateGroups(s, groups);
      if (!groups.some((g) => this.deps.rulebook.approverGroups.includes(g))) return refuse(403, "not_an_approver", "You no longer hold an approver group, so you cannot approve.");
    }
    const who = { subject: s.subject, groups };
    const context = { authTime: s.authTime, sessionHash: s.hash };
    const out: ApprovalOutcome = await this.sessions.runAs(s, () => verb === "approve"
      ? this.deps.approval.recordApproval(p.id, who, requestId, context)
      : this.deps.approval.reject(p.id, who, requestId, context));
    if (!out.ok) {
      if (verb === "reject") await this.record({ ...this.about(p, s, requestId), stage: "approval", verdict: "deny", ruleId: `approver.reject.${out.code}`, detail: authDetail(s) });
      const status = out.code === "audit_unavailable" ? 503 : ["self_approval", "not_an_approver", "approver_cannot_read"].includes(out.code) ? 403 : 409;
      return this.page(res, status, messagePage(verb === "approve" ? "Not approved" : "Not rejected", out.message, s, back));
    }
    const message = verb === "approve"
      ? "Approved. The change is applied when the requester's agent tries it again, exactly once, and only if the record has not changed in between."
      : "Rejected. The change will not be made.";
    this.page(res, 200, messagePage(verb === "approve" ? "Approved" : "Rejected", message, s, back));
  }

  /** Ends the session and clears the cookie. */
  private async logout(res: ServerResponse, s: ApproverSession, requestId: string): Promise<void> {
    await this.sessions.destroy(s.hash);
    await this.record({ stage: "signin", requestId, subject: s.subject, verdict: "allow", ruleId: "approver.signout", tool: "approver", detail: `sid.${s.hash.slice(0, 24)}` });
    this.page(res, 200, messagePage("Signed out", "You are signed out of the approval page.", undefined, { href: "/login", text: "Sign in again" }), { "Set-Cookie": this.clearCookie(this.sessionCookie) });
  }

  /** Decides whether a signed-in approver may see and decide a proposal, reading the record downstream as the approver and failing closed. */
  private async visible(s: ApproverSession, p: Proposal): Promise<{ ok: true; record: Record<string, string> } | { ok: false; reason: Hidden }> {
    if (s.subject.toLowerCase() === p.requester.toLowerCase()) return { ok: false, reason: "self_approval" };
    if (!s.groups.some((g) => this.deps.rulebook.approverGroups.includes(g))) return { ok: false, reason: "not_an_approver" };
    try {
      const record = await this.sessions.runAs(s, async () => {
        const as = await this.deps.servicenow.forSubject(s.subject, p.table);
        return this.deps.servicenow.get(as, p.table, p.recordId);
      });
      return { ok: true, record };
    } catch {
      return { ok: false, reason: "approver_cannot_read" };
    }
  }

  /** The audit fields that name a proposal and the approver looking at it. */
  private about(p: Proposal | undefined, s: ApproverSession, requestId: string): Omit<AuditInput, "stage"> {
    return { requestId, subject: p?.requester ?? null, agentApp: p?.agentApp ?? null, tool: "approver", action: p?.action ?? null, table: p?.table ?? null, recordId: p?.recordId ?? null, approver: s.subject, proposalId: p?.id ?? null, rulebookVersion: this.deps.rulebook.version };
  }

  /** Writes one audit record and says whether it was stored. */
  private async record(input: AuditInput): Promise<boolean> {
    try {
      await this.deps.audit.record(input);
      return true;
    } catch (e) {
      this.deps.logger.error("audit_unavailable", { requestId: input.requestId, error: describeError(e) });
      return false;
    }
  }

  /** Reads a urlencoded form body of at most 8 KiB, or returns undefined. */
  private async readForm(req: IncomingMessage): Promise<URLSearchParams | undefined> {
    const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (type !== "application/x-www-form-urlencoded") return undefined;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      const b = c as Buffer;
      size += b.length;
      if (size > MAX_FORM) return undefined;
      chunks.push(b);
    }
    return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  }

  /** Returns a cookie's value when the request carries it exactly once. */
  private cookie(req: IncomingMessage, name: string): string | undefined {
    const header = req.headers.cookie;
    if (!header) return undefined;
    const values = header.split(";").map((p) => p.trim()).filter((p) => p.startsWith(`${name}=`)).map((p) => p.slice(name.length + 1));
    return values.length === 1 && values[0] ? values[0] : undefined;
  }

  /** Builds a Set-Cookie value: HttpOnly, path /, Secure unless turned off for local tests. */
  private cookieHeader(name: string, value: string, o: { sameSite: "Strict" | "Lax"; maxAge: number }): string {
    return `${name}=${value}; Path=/; HttpOnly; SameSite=${o.sameSite}; Max-Age=${o.maxAge}${this.deps.config.secureCookies ? "; Secure" : ""}`;
  }

  /** Builds a Set-Cookie value that removes a cookie. */
  private clearCookie(name: string): string {
    return this.cookieHeader(name, "", { sameSite: "Strict", maxAge: 0 });
  }

  /** Sends an HTML page with the security headers. */
  private page(res: ServerResponse, status: number, html: string, extra: Record<string, string> = {}): void {
    this.raw(res, status, "text/html; charset=utf-8", html, extra);
  }

  /** Sends a 303 redirect with the security headers. */
  private redirect(res: ServerResponse, location: string, extra: Record<string, string> = {}): void {
    this.raw(res, 303, "text/html; charset=utf-8", `<!doctype html><title>Redirecting</title><a href="${escapeHtml(location)}">Continue</a>`, { Location: location, ...extra });
  }

  /** Sends a response with every security header set. */
  private raw(res: ServerResponse, status: number, type: string, body: string, extra: Record<string, string> = {}): void {
    const headers: Record<string, string> = {
      "Content-Type": type,
      "Content-Security-Policy": CSP,
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Cache-Control": "no-store",
      ...(this.deps.config.secureCookies ? { "Strict-Transport-Security": "max-age=31536000" } : {}),
      ...extra,
    };
    for (const [k, v] of Object.entries(headers)) if (!res.hasHeader(k)) res.setHeader(k, v);
    res.writeHead(status);
    res.end(body);
  }
}

/** The approver's sign-in facts as a short audit detail code. */
function authDetail(s: ApproverSession): string {
  return `auth_time.${s.authTime}.sid.${s.hash.slice(0, 24)}`;
}

/** Builds the approval page on top of a gateway's approval service, audit log, rulebook, ServiceNow backend, sign-in limiter and (when shared) session store. */
export function createApprover(gateway: Pick<Gateway, "approval" | "rulebook" | "servicenow" | "audit" | "clock" | "logger" | "approverSignInGuard" | "shared" | "pause">, config: ApproverHttpConfig): ApproverHttp {
  return new ApproverHttp({
    config, approval: gateway.approval, rulebook: gateway.rulebook, servicenow: gateway.servicenow, audit: gateway.audit, clock: gateway.clock, logger: gateway.logger,
    guard: gateway.approverSignInGuard, pause: gateway.pause,
    ...(gateway.shared ? { sessionBackend: gateway.shared.sessions, loginBackend: gateway.shared.logins, loginGuard: gateway.shared.signInGuard("login", config.loginStartLimit ?? DEFAULT_LOGIN_START_LIMIT) } : {}),
    readiness: [
      ...(gateway.shared ? [databaseCheck(gateway.shared.db)] : []),
      ...(config.jwksUrl ? [keysCheck("signing_keys", config.jwksUrl, gateway.clock, config.keysCheck)] : []),
    ],
  });
}
