import type { Clock } from "../clock.js";
import { runWithInbound } from "../identity/inbound.js";
import { sha256 } from "../util.js";
import { randomToken } from "./oidc.js";

/** One signed-in approver, as the server remembers them. The session id itself is never stored, only its hash. */
export interface ApproverSession {
  /** SHA-256 hex of the session id (the cookie value). Also what an approval record carries. */
  hash: string;
  subject: string;
  groups: string[];
  /** When the approver last authenticated at the identity provider, in seconds since the epoch. */
  authTime: number;
  createdAt: number;
  lastSeenAt: number;
  /** The per-session token every form must send back. */
  csrf: string;
}

export interface SessionLimits {
  /** A session unused for this many seconds ends. */
  idleSeconds: number;
  /** A session ends this many seconds after sign-in, however busy it is. */
  absoluteSeconds: number;
  /** At most this many sessions are kept; the oldest goes first. */
  maxSessions?: number;
}

export type SessionLookup =
  | { state: "ok"; session: ApproverSession }
  | { state: "expired"; session: ApproverSession; reason: "idle" | "absolute" }
  | { state: "none" };

/** What the store keeps per session: the public facts, and the provider's access token behind a closure (never a property). */
interface Entry {
  session: ApproverSession;
  inbound: () => string | undefined;
}

/**
 * The server-side store of approver sessions, in memory. The browser holds only a random id; the store is keyed by
 * its SHA-256, so a dump of the store cannot be replayed as cookies. Idle and absolute timeouts are enforced on
 * every lookup, and an expired session is removed.
 */
export class SessionStore {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly clock: Clock, private readonly limits: SessionLimits) {}

  /** Starts a session for a verified sign-in and returns it with the cookie value that names it. */
  create(who: { subject: string; groups: string[]; authTime: number }, accessToken?: string): { session: ApproverSession; cookieValue: string } {
    const cookieValue = randomToken(32);
    const now = this.clock.now();
    const session: ApproverSession = { hash: sha256(cookieValue), subject: who.subject, groups: [...who.groups], authTime: who.authTime, createdAt: now, lastSeenAt: now, csrf: randomToken(32) };
    this.entries.set(session.hash, { session, inbound: () => accessToken });
    const max = this.limits.maxSessions ?? 10_000;
    while (this.entries.size > max) this.entries.delete(this.entries.keys().next().value as string);
    return { session: { ...session, groups: [...session.groups] }, cookieValue };
  }

  /** Finds the session a cookie value names, enforcing the timeouts, and marks it used. */
  lookup(cookieValue: string | undefined): SessionLookup {
    if (!cookieValue) return { state: "none" };
    const hash = sha256(cookieValue);
    const e = this.entries.get(hash);
    if (!e) return { state: "none" };
    const now = this.clock.now();
    const s = e.session;
    if (now - s.createdAt > this.limits.absoluteSeconds * 1000) { this.entries.delete(hash); return { state: "expired", session: { ...s }, reason: "absolute" }; }
    if (now - s.lastSeenAt > this.limits.idleSeconds * 1000) { this.entries.delete(hash); return { state: "expired", session: { ...s }, reason: "idle" }; }
    s.lastSeenAt = now;
    return { state: "ok", session: { ...s, groups: [...s.groups] } };
  }

  /** Ends a session. */
  destroy(hash: string): void {
    this.entries.delete(hash);
  }

  /** Runs a function inside the approver's own request context, so a downstream identity provider acts as the approver and nobody else. */
  runAs<T>(session: ApproverSession, fn: () => Promise<T>): Promise<T> {
    const token = this.entries.get(session.hash)?.inbound();
    return token ? runWithInbound(session.subject, token, fn) : fn();
  }

  /** How many sessions are open, for tests. */
  get size(): number {
    return this.entries.size;
  }
}

/** A sign-in that has been sent to the provider and not yet come back. */
export interface PendingLogin {
  verifier: string;
  nonce: string;
  /** SHA-256 of the value in the browser's login cookie, so only the browser that started the sign-in can finish it. */
  bindingHash: string;
  returnTo: string;
  maxAgeSeconds: number;
  createdAt: number;
}

/** Sign-ins in progress, keyed by their state value. Each can be used once and expires after a few minutes. */
export class PendingLogins {
  private readonly items = new Map<string, PendingLogin>();

  constructor(private readonly clock: Clock, private readonly ttlSeconds = 600, private readonly max = 1000) {}

  /** Remembers a sign-in under a new random state value and returns that value. */
  add(p: Omit<PendingLogin, "createdAt">): string {
    const state = randomToken(24);
    this.items.set(state, { ...p, createdAt: this.clock.now() });
    while (this.items.size > this.max) this.items.delete(this.items.keys().next().value as string);
    return state;
  }

  /** Takes a sign-in out by its state value (once only); says whether it had expired. */
  take(state: string): { login: PendingLogin; expired: boolean } | undefined {
    const p = this.items.get(state);
    if (!p) return undefined;
    this.items.delete(state);
    return { login: p, expired: this.clock.now() - p.createdAt > this.ttlSeconds * 1000 };
  }
}
