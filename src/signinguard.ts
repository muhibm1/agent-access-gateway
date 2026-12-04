import type { Clock } from "./clock.js";
import { sha256 } from "./util.js";

export interface SignInLimit {
  /** Failed sign-ins one source may make in a window before it is refused and no longer audited one by one. */
  maxFailures: number;
  /** The window length in seconds. */
  windowSeconds: number;
}

/** The defaults used when a deployment does not set its own. */
export const DEFAULT_SIGN_IN_LIMIT: SignInLimit = { maxFailures: 10, windowSeconds: 60 };

export type FailureVerdict =
  | { kind: "within" }
  | { kind: "first_over"; retryAfterSeconds: number }
  | { kind: "over"; retryAfterSeconds: number };

/** A window that closed after refusing requests: how many refusals were not audited one by one. */
export interface WindowSummary {
  /** A short hash of the source, so the log names a source without holding its address. */
  source: string;
  suppressed: number;
}

const MAX_SOURCES = 10_000;

/** What the MCP endpoint and the approval page call: the in-memory SignInGuard answers at once, a shared one after a round trip. */
export interface FailedSignInLimiter {
  /** Records one failed sign-in from a source and says whether it is within the allowance. */
  recordFailure(source: string): FailureVerdict | Promise<FailureVerdict>;
  /** Removes closed windows and returns a summary for each that refused requests without auditing them one by one. */
  sweep(): WindowSummary[] | Promise<WindowSummary[]>;
  /** Returns summaries for open windows that refused requests and clears them; used when a listener stops. */
  drain(): WindowSummary[] | Promise<WindowSummary[]>;
}

/** Decides the verdict for a failure count in a window. Shared by the memory and database guards. */
export function verdictFor(failures: number, windowStart: number, now: number, limit: SignInLimit): FailureVerdict {
  if (failures <= limit.maxFailures) return { kind: "within" };
  const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + limit.windowSeconds * 1000 - now) / 1000));
  return failures === limit.maxFailures + 1 ? { kind: "first_over", retryAfterSeconds } : { kind: "over", retryAfterSeconds };
}

/** Returns a short, stable, non-reversible label for a network source. */
export function sourceLabel(source: string): string {
  return `src_${sha256(source).slice(0, 12)}`;
}

/**
 * Counts failed sign-ins per source in fixed windows. Within the allowance each failure is audited as before; past it the source
 * gets a refusal, the first refusal is audited once, the rest are only counted and summarised when the window closes. A valid
 * token is never refused by this guard, so one noisy source cannot lock out other people behind the same address.
 */
export class SignInGuard implements FailedSignInLimiter {
  private readonly sources = new Map<string, { windowStart: number; failures: number; suppressed: number }>();

  constructor(private readonly clock: Clock, private readonly limit: SignInLimit = DEFAULT_SIGN_IN_LIMIT) {}

  /** Records one failed sign-in from a source and says whether it is within the allowance. */
  recordFailure(source: string): FailureVerdict {
    const now = this.clock.now();
    const windowMs = this.limit.windowSeconds * 1000;
    let s = this.sources.get(source);
    if (!s || now - s.windowStart >= windowMs) {
      s = { windowStart: now, failures: 0, suppressed: 0 };
      this.sources.set(source, s);
      if (this.sources.size > MAX_SOURCES) this.sources.delete(this.sources.keys().next().value as string);
    }
    s.failures++;
    if (s.failures <= this.limit.maxFailures) return { kind: "within" };
    const retryAfterSeconds = Math.max(1, Math.ceil((s.windowStart + windowMs - now) / 1000));
    s.suppressed++;
    return s.failures === this.limit.maxFailures + 1 ? { kind: "first_over", retryAfterSeconds } : { kind: "over", retryAfterSeconds };
  }

  /** Removes closed windows and returns one summary for each that refused requests without auditing them one by one. */
  sweep(): WindowSummary[] {
    const now = this.clock.now();
    const windowMs = this.limit.windowSeconds * 1000;
    const out: WindowSummary[] = [];
    for (const [source, s] of this.sources) {
      if (now - s.windowStart < windowMs) continue;
      this.sources.delete(source);
      if (s.suppressed > 1) out.push({ source: sourceLabel(source), suppressed: s.suppressed - 1 });
    }
    return out;
  }

  /** Returns a summary for every open window that has refused requests, and clears them; used when the gateway stops. */
  drain(): WindowSummary[] {
    const out: WindowSummary[] = [];
    for (const [source, s] of this.sources) if (s.suppressed > 1) out.push({ source: sourceLabel(source), suppressed: s.suppressed - 1 });
    this.sources.clear();
    return out;
  }
}
