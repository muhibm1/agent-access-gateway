import type { Clock } from "./clock.js";
import { type Database, databaseAnswers } from "./store/db.js";

/** One dependency a process needs before it can take work. */
export interface ReadinessCheck {
  /** A fixed name shown in the readiness answer, such as "database" or "signing_keys". */
  name: string;
  /** True when the dependency can be used now. Never throws. */
  check(): Promise<boolean>;
}

/** What /readyz answers: ready only when every check passes; each check by name, with no detail from the failure. */
export interface ReadinessReport {
  ready: boolean;
  checks: Record<string, "ok" | "failing">;
}

/** Runs every check at once and reports them together. */
export async function readinessReport(checks: ReadinessCheck[]): Promise<ReadinessReport> {
  const results = await Promise.all(checks.map(async (c) => [c.name, await c.check().catch(() => false)] as const));
  return { ready: results.every(([, ok]) => ok), checks: Object.fromEntries(results.map(([n, ok]) => [n, ok ? "ok" : "failing"])) };
}

/** Checks that the shared database answers a trivial query within the pool's own timeouts. */
export function databaseCheck(db: Database): ReadinessCheck {
  return { name: "database", check: () => databaseAnswers(db) };
}

export interface KeysCheckOptions {
  /** How long a successful fetch of the signing keys counts as reachable, in seconds. Defaults to 300. */
  windowSeconds?: number;
  /** How long one fetch may take, in milliseconds. Defaults to 3000. */
  timeoutMs?: number;
  /** For tests. */
  fetch?: typeof fetch;
}

/**
 * Checks that the identity provider's signing keys (its JWKS) could be fetched within the window. A fetch that
 * succeeded inside the window is enough, so probes do not hit the provider every few seconds; once the window has
 * passed the keys are fetched again, and the check fails until a fetch succeeds.
 */
export function keysCheck(name: string, jwksUrl: string, clock: Clock, o: KeysCheckOptions = {}): ReadinessCheck {
  const windowMs = (o.windowSeconds ?? 300) * 1000;
  const doFetch = o.fetch ?? fetch;
  let lastOk: number | undefined;
  return {
    name,
    async check() {
      const now = clock.now();
      if (lastOk !== undefined && now - lastOk <= windowMs) return true;
      try {
        const res = await doFetch(jwksUrl, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(o.timeoutMs ?? 3000) });
        if (res.status !== 200) { await res.body?.cancel(); return false; }
        const body = (await res.json()) as { keys?: unknown };
        if (!Array.isArray(body?.keys) || body.keys.length === 0) return false;
        lastOk = clock.now();
        return true;
      } catch {
        return false;
      }
    },
  };
}
