import type { LeaseClaim, Proposal, ProposalStatus, ProposalStore } from "../approval.js";
import type { AuditWriterLock } from "../audit.js";
import type { SessionBackend, SessionRecord } from "../approver/sessions.js";
import type { Clock } from "../clock.js";
import type { IdempotencyClaim, IdempotencyStore } from "../idempotency.js";
import { type BucketSpec, type DailyResult, refilled, type SharedLimitStore, type TakeResult, waitForToken } from "../limits.js";
import { describeError, type Logger } from "../log.js";
import { DEFAULT_SIGN_IN_LIMIT, type FailedSignInLimiter, type FailureVerdict, type SignInLimit, sourceLabel, verdictFor, type WindowSummary } from "../signinguard.js";
import { type Database, LOCKS, withTransaction } from "./db.js";

/**
 * Proposals in the shared database. Status changes go through swap, an UPDATE that matches the status (and, for a
 * proposal being applied, the lease) the caller read, so two processes can never both take a proposal out of one
 * state. The synchronous get, put and list work on this process's copy; put also queues the write to the database,
 * and every database read or write waits for queued writes first.
 */
export class PgProposalStore implements ProposalStore {
  private readonly cache = new Map<string, Proposal>();
  private queued: Promise<void> = Promise.resolve();

  constructor(private readonly db: Database, private readonly logger?: Logger) {}

  /** Returns this process's latest copy of a proposal. */
  get(id: string): Proposal | undefined {
    const p = this.cache.get(id);
    return p ? structuredClone(p) : undefined;
  }

  /** Replaces a proposal here at once and in the database next. */
  put(p: Proposal): void {
    const copy = structuredClone(p);
    this.cache.set(p.id, copy);
    this.queued = this.queued.then(() => this.upsert(copy)).catch((e: unknown) => this.logger?.error("proposal_write_failed", { proposalId: p.id, error: describeError(e) }));
  }

  /** Returns this process's copies of every proposal it has seen. */
  list(): Proposal[] {
    return [...this.cache.values()].map((p) => structuredClone(p));
  }

  /** Reads a proposal from the database. */
  async load(id: string): Promise<Proposal | undefined> {
    await this.queued;
    const r = await this.db.pool.query<{ data: Proposal }>("SELECT data FROM proposals WHERE id = $1", [id]);
    const p = r.rows[0]?.data;
    if (!p) return undefined;
    this.cache.set(id, structuredClone(p));
    return p;
  }

  /** Reads every proposal from the database. */
  async loadAll(): Promise<Proposal[]> {
    await this.queued;
    const r = await this.db.pool.query<{ data: Proposal }>("SELECT data FROM proposals ORDER BY created_at");
    for (const row of r.rows) this.cache.set(row.data.id, structuredClone(row.data));
    return r.rows.map((row) => row.data);
  }

  /** Adds a new proposal. */
  async insert(p: Proposal): Promise<void> {
    await this.queued;
    await this.db.pool.query(
      "INSERT INTO proposals (id, status, requester, expires_at, created_at, lease_owner, lease_until, data) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      [p.id, p.status, p.requester, p.expiresAt, p.createdAt, p.applyLease?.owner ?? null, p.applyLease?.until ?? null, JSON.stringify(p)],
    );
    this.cache.set(p.id, structuredClone(p));
  }

  /** Saves a proposal only while the stored status (and lease) still allow this caller to move it. */
  async swap(p: Proposal, from: ProposalStatus, lease?: LeaseClaim): Promise<boolean> {
    await this.queued;
    const r = await this.db.pool.query(
      `UPDATE proposals SET status = $3, lease_owner = $4, lease_until = $5, data = $6
       WHERE id = $1 AND status = $2
         AND ($2 <> 'applying' OR lease_owner IS NULL OR ($7::text IS NOT NULL AND (lease_owner = $7 OR lease_until < $8)))
       RETURNING id`,
      [p.id, from, p.status, p.applyLease?.owner ?? null, p.applyLease?.until ?? null, JSON.stringify(p), lease?.owner ?? null, lease?.now ?? 0],
    );
    if (r.rowCount !== 1) return false;
    this.cache.set(p.id, structuredClone(p));
    return true;
  }

  /** Waits until every queued write has reached the database. */
  async flush(): Promise<void> {
    await this.queued;
  }

  private async upsert(p: Proposal): Promise<void> {
    await this.db.pool.query(
      `INSERT INTO proposals (id, status, requester, expires_at, created_at, lease_owner, lease_until, data) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, requester = EXCLUDED.requester, expires_at = EXCLUDED.expires_at, lease_owner = EXCLUDED.lease_owner, lease_until = EXCLUDED.lease_until, data = EXCLUDED.data`,
      [p.id, p.status, p.requester, p.expiresAt, p.createdAt, p.applyLease?.owner ?? null, p.applyLease?.until ?? null, JSON.stringify(p)],
    );
  }
}

/** Token buckets and daily counters in the shared database; each call locks the rows it touches, in key order. */
export class PgLimitStore implements SharedLimitStore {
  constructor(private readonly db: Database) {}

  /** Takes one token from every bucket, or none if any is empty, in one transaction. */
  takeAll(items: Array<{ key: string; spec: BucketSpec }>, nowMs: number): Promise<TakeResult> {
    const sorted = [...items].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return withTransaction(this.db, async (c) => {
      await c.query(
        "INSERT INTO limit_buckets (key, tokens, at_ms) SELECT k, t, $3 FROM unnest($1::text[], $2::float8[]) AS u(k, t) ON CONFLICT (key) DO NOTHING",
        [sorted.map((i) => i.key), sorted.map((i) => i.spec.capacity), nowMs],
      );
      const rows = (await c.query<{ key: string; tokens: number; at_ms: string }>("SELECT key, tokens, at_ms FROM limit_buckets WHERE key = ANY($1::text[]) ORDER BY key FOR UPDATE", [sorted.map((i) => i.key)])).rows;
      const byKey = new Map(rows.map((r) => [r.key, r]));
      // Report the first bucket in the caller's order that is empty, as the memory store does.
      const current = items.map(({ key, spec }) => {
        const r = byKey.get(key)!;
        return { key, spec, tokens: refilled(r.tokens, Number(r.at_ms), nowMs, spec) };
      });
      for (const x of current) if (x.tokens < 1) return { ok: false as const, key: x.key, retryAfterMs: waitForToken(x.tokens, x.spec) };
      for (const x of current) await c.query("UPDATE limit_buckets SET tokens = $2, at_ms = $3 WHERE key = $1", [x.key, x.tokens - 1, nowMs]);
      return { ok: true as const };
    });
  }

  /** Adds one to a daily counter unless it is already at the cap, in one statement. */
  async incrementDaily(key: string, day: string, cap: number): Promise<DailyResult> {
    if (cap <= 0) return { ok: false, count: 0 };
    const r = await this.db.pool.query<{ count: number }>(
      `INSERT INTO limit_daily (key, day, count) VALUES ($1, $2, 1)
       ON CONFLICT (key, day) DO UPDATE SET count = limit_daily.count + 1 WHERE limit_daily.count < $3
       RETURNING count`,
      [key, day, cap],
    );
    if (r.rows[0]) return { ok: true, count: r.rows[0].count };
    const now = await this.db.pool.query<{ count: number }>("SELECT count FROM limit_daily WHERE key = $1 AND day = $2", [key, day]);
    return { ok: false, count: now.rows[0]?.count ?? cap };
  }
}

/** Client request ids in the shared database: a claim is one INSERT, so only one process can run a given request. */
export class PgIdempotencyStore implements IdempotencyStore {
  constructor(private readonly db: Database) {}

  /** Claims a key, or reports what an earlier request with it left. */
  async claim(key: string, fingerprint: string, nowMs: number): Promise<IdempotencyClaim> {
    const ins = await this.db.pool.query("INSERT INTO idempotency_keys (key, fingerprint, state, created_at) VALUES ($1, $2, 'claimed', $3) ON CONFLICT (key) DO NOTHING RETURNING key", [key, fingerprint, nowMs]);
    if (ins.rowCount === 1) return { kind: "new" };
    const r = (await this.db.pool.query<{ fingerprint: string; state: string; outcome: unknown }>("SELECT fingerprint, state, outcome FROM idempotency_keys WHERE key = $1", [key])).rows[0];
    if (!r) return this.claim(key, fingerprint, nowMs);
    if (r.fingerprint !== fingerprint) return { kind: "mismatch" };
    return r.state === "done" ? { kind: "done", outcome: r.outcome } : { kind: "in_progress" };
  }

  /** Records the outcome of a landed write. */
  async complete(key: string, fingerprint: string, outcome: unknown): Promise<void> {
    await this.db.pool.query("UPDATE idempotency_keys SET state = 'done', outcome = $3 WHERE key = $1 AND fingerprint = $2", [key, fingerprint, JSON.stringify(outcome)]);
  }

  /** Forgets a claim whose request wrote nothing. */
  async release(key: string): Promise<void> {
    await this.db.pool.query("DELETE FROM idempotency_keys WHERE key = $1 AND state = 'claimed'", [key]);
  }
}

/**
 * Failed sign-ins per source in the shared database, in the same fixed windows as the in-memory guard. Sources are
 * stored as a short hash with a prefix naming the listener, never as an address.
 */
export class PgSignInGuard implements FailedSignInLimiter {
  constructor(private readonly db: Database, private readonly clock: Clock, private readonly limit: SignInLimit = DEFAULT_SIGN_IN_LIMIT, private readonly prefix = "mcp") {}

  /** Counts one failed sign-in from a source, atomically, and says whether it is within the allowance. */
  async recordFailure(source: string): Promise<FailureVerdict> {
    const now = this.clock.now();
    const windowMs = this.limit.windowSeconds * 1000;
    const r = await this.db.pool.query<{ window_start: string; failures: number }>(
      `INSERT INTO signin_failures (source, window_start, failures, suppressed) VALUES ($1, $2, 1, CASE WHEN 1 > $4 THEN 1 ELSE 0 END)
       ON CONFLICT (source) DO UPDATE SET
         window_start = CASE WHEN $2 - signin_failures.window_start >= $3 THEN $2 ELSE signin_failures.window_start END,
         failures = CASE WHEN $2 - signin_failures.window_start >= $3 THEN 1 ELSE signin_failures.failures + 1 END,
         suppressed = CASE WHEN $2 - signin_failures.window_start >= $3 THEN (CASE WHEN 1 > $4 THEN 1 ELSE 0 END)
                           WHEN signin_failures.failures + 1 > $4 THEN signin_failures.suppressed + 1 ELSE signin_failures.suppressed END
       RETURNING window_start, failures`,
      [this.key(source), now, windowMs, this.limit.maxFailures],
    );
    const row = r.rows[0]!;
    return verdictFor(row.failures, Number(row.window_start), now, this.limit);
  }

  /** Removes closed windows for this listener and returns a summary for each that refused requests without auditing them. */
  async sweep(): Promise<WindowSummary[]> {
    const r = await this.db.pool.query<{ source: string; suppressed: number }>(
      "DELETE FROM signin_failures WHERE source LIKE $1 AND $2 - window_start >= $3 RETURNING source, suppressed",
      [`${this.prefix}:%`, this.clock.now(), this.limit.windowSeconds * 1000],
    );
    return r.rows.filter((x) => x.suppressed > 1).map((x) => ({ source: x.source.slice(this.prefix.length + 1), suppressed: x.suppressed - 1 }));
  }

  /** Leaves open windows in place: other processes share them, and a later sweep summarises them. */
  async drain(): Promise<WindowSummary[]> {
    return [];
  }

  private key(source: string): string {
    return `${this.prefix}:${sourceLabel(source)}`;
  }
}

/** Approver sessions in the shared database, so any approval page process can serve a signed-in approver. */
export class PgSessionBackend implements SessionBackend {
  constructor(private readonly db: Database) {}

  /** Adds a session. */
  async insert(r: SessionRecord): Promise<void> {
    await this.db.pool.query(
      "INSERT INTO approver_sessions (hash, subject, groups, auth_time, created_at, last_seen_at, csrf, sealed_token) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      [r.hash, r.subject, JSON.stringify(r.groups), r.authTime, r.createdAt, r.lastSeenAt, r.csrf, r.sealedToken ?? null],
    );
  }

  /** Finds a session by the hash of its id. */
  async get(hash: string): Promise<SessionRecord | undefined> {
    const r = (await this.db.pool.query<{ hash: string; subject: string; groups: string[]; auth_time: string; created_at: string; last_seen_at: string; csrf: string; sealed_token: string | null }>(
      "SELECT hash, subject, groups, auth_time, created_at, last_seen_at, csrf, sealed_token FROM approver_sessions WHERE hash = $1", [hash])).rows[0];
    if (!r) return undefined;
    return { hash: r.hash, subject: r.subject, groups: r.groups, authTime: Number(r.auth_time), createdAt: Number(r.created_at), lastSeenAt: Number(r.last_seen_at), csrf: r.csrf, ...(r.sealed_token ? { sealedToken: r.sealed_token } : {}) };
  }

  /** Marks a session used. */
  async touch(hash: string, lastSeenAt: number): Promise<void> {
    await this.db.pool.query("UPDATE approver_sessions SET last_seen_at = GREATEST(last_seen_at, $2) WHERE hash = $1", [hash, lastSeenAt]);
  }

  /** Removes a session. */
  async delete(hash: string): Promise<void> {
    await this.db.pool.query("DELETE FROM approver_sessions WHERE hash = $1", [hash]);
  }

  /** Counts the sessions. */
  async count(): Promise<number> {
    return Number((await this.db.pool.query<{ n: string }>("SELECT count(*) AS n FROM approver_sessions")).rows[0]!.n);
  }
}

/** A transaction-scoped advisory lock: one audit record is appended at a time across every process on this database. */
export class PgAuditWriterLock implements AuditWriterLock {
  constructor(private readonly db: Database) {}

  /** Runs fn holding the lock; the lock goes with the transaction, also if the process dies. */
  run<T>(fn: () => Promise<T>): Promise<T> {
    return withTransaction(this.db, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock($1)", [LOCKS.auditWriter]);
      return fn();
    });
  }
}

/** Every Postgres store a gateway or approval page process uses, built over one pool. */
export interface SharedStores {
  db: Database;
  proposals: PgProposalStore;
  limits: PgLimitStore;
  idempotency: PgIdempotencyStore;
  /** Builds a failed sign-in guard for one listener ("mcp" or "approver"). */
  signInGuard(prefix: string, limit?: SignInLimit): PgSignInGuard;
  sessions: PgSessionBackend;
  auditLock: PgAuditWriterLock;
}

/** Builds the shared stores over an open database. */
export function sharedStores(db: Database, clock: Clock, logger?: Logger): SharedStores {
  return {
    db,
    proposals: new PgProposalStore(db, logger),
    limits: new PgLimitStore(db),
    idempotency: new PgIdempotencyStore(db),
    signInGuard: (prefix, limit) => new PgSignInGuard(db, clock, limit, prefix),
    sessions: new PgSessionBackend(db),
    auditLock: new PgAuditWriterLock(db),
  };
}
