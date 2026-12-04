import type { Clock } from "../clock.js";
import { describeError, type Logger } from "../log.js";
import { type Database, LOCKS } from "./db.js";

/** How long each kind of shared state is kept after it stops mattering, in seconds. */
export interface RetentionWindows {
  /** Sessions unused for this long are removed (they have already timed out). */
  sessionsSeconds: number;
  /** Limit buckets and failed sign-in windows untouched for this long, and daily counters older than this, are removed. */
  countersSeconds: number;
  /**
   * Client request ids whose outcome was recorded longer ago than this are removed; a repeat after that runs as new.
   * The age counts from the outcome (complete() moves created_at to it), not from the first claim.
   */
  idempotencySeconds: number;
  /** Proposals that expired this long ago are removed, whatever their status, unless one is being applied now. */
  proposalsSeconds: number;
}

export const DEFAULT_RETENTION: RetentionWindows = {
  sessionsSeconds: 86_400,
  countersSeconds: 2 * 86_400,
  idempotencySeconds: 7 * 86_400,
  proposalsSeconds: 30 * 86_400,
};

/** How many rows one run removed, by table. */
export type RetentionReport = Record<"approver_sessions" | "pending_logins" | "limit_buckets" | "limit_daily" | "signin_failures" | "idempotency_keys" | "proposals", number>;

/**
 * Removes shared state that has outlived its window. It never touches the audit table (which also refuses deletes by
 * itself), a client request id still claimed by an attempt (only a later attempt may resolve that), or a proposal
 * being applied under a live lease. Runs in one process at a time, by advisory lock; returns undefined when another
 * process holds it.
 */
export async function runRetention(db: Database, clock: Clock, w: RetentionWindows = DEFAULT_RETENTION): Promise<RetentionReport | undefined> {
  const c = await db.pool.connect();
  try {
    const got = (await c.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [LOCKS.retention])).rows[0]?.ok;
    if (!got) return undefined;
    try {
      const now = clock.now();
      const del = async (sql: string, params: unknown[]): Promise<number> => (await c.query(sql, params)).rowCount ?? 0;
      return {
        approver_sessions: await del("DELETE FROM approver_sessions WHERE last_seen_at < $1", [now - w.sessionsSeconds * 1000]),
        pending_logins: await del("DELETE FROM pending_logins WHERE expires_at < $1", [now]),
        limit_buckets: await del("DELETE FROM limit_buckets WHERE at_ms < $1", [now - w.countersSeconds * 1000]),
        limit_daily: await del("DELETE FROM limit_daily WHERE day < $1", [new Date(now - w.countersSeconds * 1000).toISOString().slice(0, 10)]),
        signin_failures: await del("DELETE FROM signin_failures WHERE window_start < $1", [now - w.countersSeconds * 1000]),
        idempotency_keys: await del("DELETE FROM idempotency_keys WHERE state = 'done' AND created_at < $1", [now - w.idempotencySeconds * 1000]),
        proposals: await del("DELETE FROM proposals WHERE expires_at < $1 AND NOT (status = 'applying' AND lease_until IS NOT NULL AND lease_until >= $2)", [now - w.proposalsSeconds * 1000, now]),
      };
    } finally {
      await c.query("SELECT pg_advisory_unlock($1)", [LOCKS.retention]);
    }
  } finally {
    c.release();
  }
}

/** Runs the retention job now and then every intervalSeconds until stopped; failures are logged, never thrown. */
export function scheduleRetention(db: Database, clock: Clock, logger: Logger, w: RetentionWindows, intervalSeconds: number): { stop(): Promise<void> } {
  let running: Promise<void> = Promise.resolve();
  const once = (): void => {
    running = running.then(async () => {
      try {
        const r = await runRetention(db, clock, w);
        if (r) logger.info("retention_run", r);
      } catch (e) {
        logger.error("retention_failed", { error: describeError(e) });
      }
    });
  };
  once();
  const timer = setInterval(once, intervalSeconds * 1000);
  timer.unref();
  return { async stop() { clearInterval(timer); await running; } };
}
