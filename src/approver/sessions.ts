import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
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

/** A session as a backend stores it: the public facts plus the provider's access token, sealed. */
export interface SessionRecord extends ApproverSession {
  /** The access token encrypted under a key derived from the session id, which the store never holds. */
  sealedToken?: string;
}

/** Where sessions are kept: in this process's memory, or in the shared database. */
export interface SessionBackend {
  /** Adds a new session. */
  insert(r: SessionRecord): Promise<void>;
  /** Finds a session by the hash of its id. */
  get(hash: string): Promise<SessionRecord | undefined>;
  /** Marks a session used. */
  touch(hash: string, lastSeenAt: number): Promise<void>;
  /** Removes a session. */
  delete(hash: string): Promise<void>;
  /** Counts the sessions kept. */
  count(): Promise<number>;
}

/** Sessions in memory, at most a given number, oldest dropped first. */
export class MemorySessionBackend implements SessionBackend {
  private readonly items = new Map<string, SessionRecord>();

  constructor(private readonly max = 10_000) {}

  /** Adds a session. */
  async insert(r: SessionRecord): Promise<void> {
    this.items.set(r.hash, structuredClone(r));
    while (this.items.size > this.max) this.items.delete(this.items.keys().next().value as string);
  }

  /** Finds a session. */
  async get(hash: string): Promise<SessionRecord | undefined> {
    const r = this.items.get(hash);
    return r ? structuredClone(r) : undefined;
  }

  /** Marks a session used. */
  async touch(hash: string, lastSeenAt: number): Promise<void> {
    const r = this.items.get(hash);
    if (r) r.lastSeenAt = lastSeenAt;
  }

  /** Removes a session. */
  async delete(hash: string): Promise<void> {
    this.items.delete(hash);
  }

  /** Counts the sessions. */
  async count(): Promise<number> {
    return this.items.size;
  }
}

export interface SessionLimits {
  /** A session unused for this many seconds ends. */
  idleSeconds: number;
  /** A session ends this many seconds after sign-in, however busy it is. */
  absoluteSeconds: number;
}

export type SessionLookup =
  | { state: "ok"; session: ApproverSession }
  | { state: "expired"; session: ApproverSession; reason: "idle" | "absolute" }
  | { state: "none" };

/** Derives the key that seals a session's access token from the session id. */
function sealingKey(cookieValue: string): Buffer {
  return Buffer.from(hkdfSync("sha256", cookieValue, "aag-approver-session", "access-token", 32));
}

/** Encrypts an access token with AES-256-GCM under the session's key. */
function seal(cookieValue: string, token: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", sealingKey(cookieValue), iv);
  const ct = Buffer.concat([c.update(token, "utf8"), c.final()]);
  return [iv, ct, c.getAuthTag()].map((b) => b.toString("base64url")).join(".");
}

/** Decrypts a sealed access token, or returns undefined when it does not open with this session's key. */
function unseal(cookieValue: string, sealed: string): string | undefined {
  try {
    const [iv, ct, tag] = sealed.split(".").map((s) => Buffer.from(s, "base64url"));
    const d = createDecipheriv("aes-256-gcm", sealingKey(cookieValue), iv!);
    d.setAuthTag(tag!);
    return Buffer.concat([d.update(ct!), d.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}

/**
 * Approver sessions. The browser holds only a random id; the backend is keyed by its SHA-256, so a copy of the
 * store cannot be replayed as cookies, and the identity provider's access token is sealed under a key derived from
 * the id, so a copy of the store cannot be used to act as the approver either. Idle and absolute timeouts are
 * enforced on every lookup, and an expired session is removed.
 */
export class SessionStore {
  private readonly tokens = new WeakMap<ApproverSession, () => string | undefined>();

  constructor(private readonly clock: Clock, private readonly limits: SessionLimits, private readonly backend: SessionBackend = new MemorySessionBackend()) {}

  /** Starts a session for a verified sign-in and returns it with the cookie value that names it. */
  async create(who: { subject: string; groups: string[]; authTime: number }, accessToken?: string): Promise<{ session: ApproverSession; cookieValue: string }> {
    const cookieValue = randomToken(32);
    const now = this.clock.now();
    const session: ApproverSession = { hash: sha256(cookieValue), subject: who.subject, groups: [...who.groups], authTime: who.authTime, createdAt: now, lastSeenAt: now, csrf: randomToken(32) };
    await this.backend.insert({ ...session, ...(accessToken ? { sealedToken: seal(cookieValue, accessToken) } : {}) });
    this.tokens.set(session, () => accessToken);
    return { session, cookieValue };
  }

  /** Finds the session a cookie value names, enforcing the timeouts, and marks it used. */
  async lookup(cookieValue: string | undefined): Promise<SessionLookup> {
    if (!cookieValue) return { state: "none" };
    const hash = sha256(cookieValue);
    const r = await this.backend.get(hash);
    if (!r) return { state: "none" };
    const { sealedToken, ...s } = r;
    const now = this.clock.now();
    if (now - s.createdAt > this.limits.absoluteSeconds * 1000) { await this.backend.delete(hash); return { state: "expired", session: s, reason: "absolute" }; }
    if (now - s.lastSeenAt > this.limits.idleSeconds * 1000) { await this.backend.delete(hash); return { state: "expired", session: s, reason: "idle" }; }
    await this.backend.touch(hash, now);
    const session: ApproverSession = { ...s, lastSeenAt: now };
    this.tokens.set(session, () => (sealedToken ? unseal(cookieValue, sealedToken) : undefined));
    return { state: "ok", session };
  }

  /** Ends a session. */
  destroy(hash: string): Promise<void> {
    return this.backend.delete(hash);
  }

  /** The identity provider's access token for a session found by lookup or create, if the provider gave one. */
  accessToken(session: ApproverSession): string | undefined {
    return this.tokens.get(session)?.();
  }

  /** Runs a function inside the approver's own request context, so a downstream identity provider acts as the approver and nobody else. */
  runAs<T>(session: ApproverSession, fn: () => Promise<T>): Promise<T> {
    const token = this.accessToken(session);
    return token ? runWithInbound(session.subject, token, fn) : fn();
  }

  /** How many sessions are kept. */
  count(): Promise<number> {
    return this.backend.count();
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

/** Sign-ins in progress, keyed by their state value. Each can be used once and expires after a few minutes. Kept per process. */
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
