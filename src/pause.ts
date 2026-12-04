import { randomUUID } from "node:crypto";
import type { AuditLog } from "./audit.js";
import type { Clock } from "./clock.js";

/** Whether the gateway takes new work, and who last changed that, when and why. */
export interface PauseState {
  paused: boolean;
  reason: string | null;
  changedBy: string | null;
  changedAt: number | null;
}

/** Where the pause switch is kept: the shared database, so every process sees one switch, or this process's memory. */
export interface PauseStore {
  /** Reads the switch as it is now. Throws when it cannot be read; callers then refuse work. */
  read(): Promise<PauseState>;
  /** Sets the switch; beforeCommit runs after the change is made and before it is kept, and if it throws nothing is kept. */
  write(state: PauseState, beforeCommit: () => Promise<void>): Promise<void>;
}

/** The pause switch in this process's memory, for a gateway without a shared database. */
export class MemoryPauseStore implements PauseStore {
  private state: PauseState = { paused: false, reason: null, changedBy: null, changedAt: null };

  /** Returns a copy of the switch. */
  async read(): Promise<PauseState> {
    return { ...this.state };
  }

  /** Runs beforeCommit, then sets the switch. */
  async write(state: PauseState, beforeCommit: () => Promise<void>): Promise<void> {
    await beforeCommit();
    this.state = { ...state };
  }
}

/** Raised when a change to the switch cannot be audited, so it was not made. */
export class PauseNotRecordedError extends Error {
  constructor() {
    super("The change to the pause switch could not be written to the audit log, so it was not made.");
    this.name = "PauseNotRecordedError";
  }
}

/**
 * The pause switch (kill switch). While paused, every new tool call and every approval decision is refused; work
 * already running finishes. The switch is read on every call, never cached, so a change made at one process is
 * seen by every process at its next call. Each change is audited, and a change whose audit record cannot be
 * written is not made.
 */
export class PauseSwitch {
  constructor(private readonly store: PauseStore, private readonly audit: AuditLog, private readonly clock: Clock) {}

  /** Reads the switch now. */
  state(): Promise<PauseState> {
    return this.store.read();
  }

  /** Pauses or resumes the gateway on behalf of a named operator, with a reason, and audits it. */
  async set(paused: boolean, by: string, reason: string): Promise<PauseState> {
    const operator = by.trim();
    const why = reason.trim();
    if (!operator) throw new Error("Name the operator who changes the pause switch.");
    if (!why) throw new Error("Give a reason for changing the pause switch.");
    const next: PauseState = { paused, reason: why.slice(0, 200), changedBy: operator.slice(0, 100), changedAt: this.clock.now() };
    const requestId = `pause_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    await this.store.write(next, async () => {
      try {
        await this.audit.record({ stage: "decision", requestId, subject: next.changedBy, tool: "admin.pause", verdict: paused ? "deny" : "allow", ruleId: paused ? "gateway.paused" : "gateway.resumed", detail: next.reason });
      } catch {
        throw new PauseNotRecordedError();
      }
    });
    return next;
  }
}
