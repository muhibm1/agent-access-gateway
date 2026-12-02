/** A source of the current time, injected so tests can move it. */
export interface Clock {
  /** Milliseconds since the Unix epoch. */
  now(): number;
}

/** The real clock. */
export const systemClock: Clock = { now: () => Date.now() };

/** A clock a test moves by hand. */
export class ManualClock implements Clock {
  private t: number;

  constructor(startIso = "2026-12-01T10:00:00.000Z") {
    this.t = Date.parse(startIso);
  }

  /** Returns the current manual time in milliseconds. */
  now(): number {
    return this.t;
  }

  /** Moves the clock forward by the given number of seconds. */
  advanceSeconds(seconds: number): void {
    this.t += seconds * 1000;
  }
}

/** Formats a clock reading as an ISO 8601 UTC string. */
export function isoAt(clock: Clock): string {
  return new Date(clock.now()).toISOString();
}
