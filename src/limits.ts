import type { Clock } from "./clock.js";

export interface BucketSpec {
  /** Most requests that can be made in a burst. */
  capacity: number;
  /** Requests added back per second. */
  refillPerSecond: number;
}

export type TakeResult = { ok: true } | { ok: false; key: string; retryAfterMs: number };
export type DailyResult = { ok: true; count: number } | { ok: false; count: number };

/** Where counters live when they answer at once: in memory, per process. SharedLimitStore is the database version. */
export interface LimitStore {
  /** Takes one token from every bucket, or none of them if any bucket is empty. */
  takeAll(items: Array<{ key: string; spec: BucketSpec }>, nowMs: number): TakeResult;
  /** Adds one to a daily counter unless it is already at the cap. */
  incrementDaily(key: string, day: string, cap: number): DailyResult;
}

/** The in-memory counters. */
export class MemoryLimitStore implements LimitStore {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly daily = new Map<string, number>();

  /** Refills each bucket for elapsed time, then takes one token from each if all have one. */
  takeAll(items: Array<{ key: string; spec: BucketSpec }>, nowMs: number): TakeResult {
    const current = items.map(({ key, spec }) => {
      const b = this.buckets.get(key) ?? { tokens: spec.capacity, at: nowMs };
      const tokens = Math.min(spec.capacity, b.tokens + ((nowMs - b.at) / 1000) * spec.refillPerSecond);
      return { key, spec, tokens };
    });
    for (const c of current) {
      if (c.tokens < 1) {
        const retryAfterMs = c.spec.refillPerSecond > 0 ? Math.ceil(((1 - c.tokens) / c.spec.refillPerSecond) * 1000) : 86_400_000;
        return { ok: false, key: c.key, retryAfterMs };
      }
    }
    for (const c of current) this.buckets.set(c.key, { tokens: c.tokens - 1, at: nowMs });
    return { ok: true };
  }

  /** Counts one change for a person on a given day. */
  incrementDaily(key: string, day: string, cap: number): DailyResult {
    const k = `${key}|${day}`;
    const n = this.daily.get(k) ?? 0;
    if (n >= cap) return { ok: false, count: n };
    this.daily.set(k, n + 1);
    return { ok: true, count: n + 1 };
  }
}

export interface LimitConfig {
  person: BucketSpec;
  app: BucketSpec;
  tool: BucketSpec;
  global: BucketSpec;
  dailyChangesPerPerson: number;
}

/** The defaults used when a deployment does not set its own. */
export const DEFAULT_LIMITS: LimitConfig = {
  person: { capacity: 30, refillPerSecond: 1 },
  app: { capacity: 120, refillPerSecond: 4 },
  tool: { capacity: 60, refillPerSecond: 2 },
  global: { capacity: 300, refillPerSecond: 10 },
  dailyChangesPerPerson: 25,
};

export type LimitResult =
  | { ok: true }
  | { ok: false; limit: "person" | "app" | "tool" | "global" | "daily_changes"; retryAfterSeconds: number };

/** Counters kept in another system (the shared database), so every call waits for an answer. */
export interface SharedLimitStore {
  /** Takes one token from every bucket, or none of them if any bucket is empty, atomically across processes. */
  takeAll(items: Array<{ key: string; spec: BucketSpec }>, nowMs: number): Promise<TakeResult>;
  /** Adds one to a daily counter unless it is already at the cap, atomically across processes. */
  incrementDaily(key: string, day: string, cap: number): Promise<DailyResult>;
}

/** What the pipeline and the approval service call: the in-memory Limiter answers at once, the shared one after a round trip. */
export interface RequestLimiter {
  /** Takes a token from the person, application, tool and global buckets for one tool call. */
  checkRequest(who: { subject: string; agentApp: string; tool: string }): LimitResult | Promise<LimitResult>;
  /** Counts one change against the person's cap for today (UTC). */
  consumeChange(subject: string): LimitResult | Promise<LimitResult>;
}

/** The buckets one tool call draws from. */
function requestItems(c: LimitConfig, who: { subject: string; agentApp: string; tool: string }): Array<{ key: string; spec: BucketSpec }> {
  return [
    { key: `person:${who.subject}`, spec: c.person },
    { key: `app:${who.agentApp}`, spec: c.app },
    { key: `tool:${who.tool}`, spec: c.tool },
    { key: "global", spec: c.global },
  ];
}

/** Turns a bucket answer into a limit result naming the bucket that refused. */
function requestResult(r: TakeResult): LimitResult {
  if (r.ok) return { ok: true };
  const limit = r.key.startsWith("person:") ? "person" : r.key.startsWith("app:") ? "app" : r.key.startsWith("tool:") ? "tool" : "global";
  return { ok: false, limit, retryAfterSeconds: Math.max(1, Math.ceil(r.retryAfterMs / 1000)) };
}

/** Turns a daily counter answer into a limit result that waits until the next UTC midnight. */
function dailyResult(r: DailyResult, now: number, day: string): LimitResult {
  if (r.ok) return { ok: true };
  const midnight = Date.parse(`${day}T00:00:00.000Z`) + 86_400_000;
  return { ok: false, limit: "daily_changes", retryAfterSeconds: Math.max(1, Math.ceil((midnight - now) / 1000)) };
}

/** Applies the token buckets (per person, per agent application, per tool, global) and the daily cap on changes. */
export class Limiter implements RequestLimiter {
  constructor(private readonly store: LimitStore, private readonly clock: Clock, private readonly config: LimitConfig = DEFAULT_LIMITS) {}

  /** Takes a token from the person, application, tool and global buckets for one tool call. */
  checkRequest(who: { subject: string; agentApp: string; tool: string }): LimitResult {
    return requestResult(this.store.takeAll(requestItems(this.config, who), this.clock.now()));
  }

  /** Counts one change against the person's cap for today (UTC). */
  consumeChange(subject: string): LimitResult {
    const now = this.clock.now();
    const day = new Date(now).toISOString().slice(0, 10);
    return dailyResult(this.store.incrementDaily(`changes:${subject}`, day, this.config.dailyChangesPerPerson), now, day);
  }
}

/** The same limits over a shared store, so every process behind one database draws from the same buckets. */
export class SharedLimiter implements RequestLimiter {
  constructor(private readonly store: SharedLimitStore, private readonly clock: Clock, private readonly config: LimitConfig = DEFAULT_LIMITS) {}

  /** Takes a token from the person, application, tool and global buckets for one tool call. */
  async checkRequest(who: { subject: string; agentApp: string; tool: string }): Promise<LimitResult> {
    return requestResult(await this.store.takeAll(requestItems(this.config, who), this.clock.now()));
  }

  /** Counts one change against the person's cap for today (UTC). */
  async consumeChange(subject: string): Promise<LimitResult> {
    const now = this.clock.now();
    const day = new Date(now).toISOString().slice(0, 10);
    return dailyResult(await this.store.incrementDaily(`changes:${subject}`, day, this.config.dailyChangesPerPerson), now, day);
  }
}

/** Refills a bucket for the time passed since it was last used. Shared by the memory and database stores. */
export function refilled(tokens: number, atMs: number, nowMs: number, spec: BucketSpec): number {
  return Math.min(spec.capacity, tokens + (Math.max(0, nowMs - atMs) / 1000) * spec.refillPerSecond);
}

/** How long until a bucket holding this many tokens has one again. */
export function waitForToken(tokens: number, spec: BucketSpec): number {
  return spec.refillPerSecond > 0 ? Math.ceil(((1 - tokens) / spec.refillPerSecond) * 1000) : 86_400_000;
}
