import { mkdirSync } from "node:fs";
import { appendFile, open, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { type Clock, isoAt } from "./clock.js";
import { sha256 } from "./util.js";

export const GENESIS = "0".repeat(64);

export type AuditStage = "signin" | "decision" | "intent" | "result" | "approval";

/** One line of the audit log. Ids and field names only: never ticket text, never a token. */
export interface AuditRecord {
  v: 1;
  seq: number;
  time: string;
  stage: AuditStage;
  requestId: string;
  subject: string | null;
  agentApp: string | null;
  tool: string | null;
  action: string | null;
  table: string | null;
  recordId: string | null;
  verdict: "allow" | "ask" | "deny" | null;
  ruleId: string | null;
  rulebookVersion: string | null;
  approver: string | null;
  downstreamStatus: number | null;
  proposalId: string | null;
  writeSeq: number | null;
  /** A short code such as "limit.person"; restricted to a safe character set. */
  detail: string | null;
  /** SHA-256 of the previous line, so an edit or a deletion breaks every later link. */
  prev: string;
}

export type AuditInput = Partial<Omit<AuditRecord, "v" | "seq" | "time" | "prev" | "stage" | "requestId">> & { stage: AuditStage; requestId: string };

/** Where audit lines are stored. */
export interface AuditSink {
  /** Appends one line (without newline) durably, or throws. */
  append(line: string): Promise<void>;
  /** Returns every line written so far. */
  readAll(): Promise<string[]>;
}

/** Keeps audit lines in memory, for tests. */
export class MemoryAuditSink implements AuditSink {
  readonly lines: string[] = [];

  /** Adds a line. */
  async append(line: string): Promise<void> {
    this.lines.push(line);
  }

  /** Returns a copy of the lines. */
  async readAll(): Promise<string[]> {
    return [...this.lines];
  }
}

/** Appends JSONL to a file and flushes it to disk before returning. */
export class FileAuditSink implements AuditSink {
  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }

  /** Appends the line plus a newline and syncs the file. */
  async append(line: string): Promise<void> {
    await appendFile(this.path, `${line}\n`, "utf8");
    const fh = await open(this.path, "r");
    try { await fh.sync(); } finally { await fh.close(); }
  }

  /** Reads the file's lines; a missing file is an empty log. */
  async readAll(): Promise<string[]> {
    try {
      return (await readFile(this.path, "utf8")).split("\n").filter((l) => l.length > 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
  }
}

/** Reduces a value to a short, id-like string so free text can never enter the log. */
function safe(value: string | null | undefined, max = 80): string | null {
  if (value === null || value === undefined) return null;
  return value.slice(0, max).replace(/[^A-Za-z0-9_.:@\/\-]/g, "?");
}

/**
 * The append-only, hash-chained audit log. Writes are one at a time, in order. A failed write
 * rejects and leaves the chain where it was, so the caller can refuse to act.
 */
export class AuditLog {
  private queue: Promise<unknown> = Promise.resolve();
  private state: { seq: number; prev: string } | undefined;

  constructor(private readonly sink: AuditSink, private readonly clock: Clock) {}

  /** Writes one record and resolves with it, or rejects if it could not be stored. */
  record(input: AuditInput): Promise<AuditRecord> {
    const run = this.queue.then(() => this.write(input));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async write(input: AuditInput): Promise<AuditRecord> {
    if (!this.state) {
      const lines = await this.sink.readAll();
      const last = lines[lines.length - 1];
      this.state = last === undefined ? { seq: 0, prev: GENESIS } : { seq: (JSON.parse(last) as AuditRecord).seq, prev: sha256(last) };
    }
    const rec: AuditRecord = {
      v: 1,
      seq: this.state.seq + 1,
      time: isoAt(this.clock),
      stage: input.stage,
      requestId: safe(input.requestId, 64) ?? "none",
      subject: safe(input.subject),
      agentApp: safe(input.agentApp),
      tool: safe(input.tool, 64),
      action: safe(input.action, 64),
      table: safe(input.table, 64),
      recordId: safe(input.recordId, 64),
      verdict: input.verdict ?? null,
      ruleId: safe(input.ruleId, 80),
      rulebookVersion: safe(input.rulebookVersion, 40),
      approver: safe(input.approver),
      downstreamStatus: input.downstreamStatus ?? null,
      proposalId: safe(input.proposalId, 64),
      writeSeq: input.writeSeq ?? null,
      detail: safe(input.detail, 80),
      prev: this.state.prev,
    };
    const line = JSON.stringify(rec);
    await this.sink.append(line);
    this.state = { seq: rec.seq, prev: sha256(line) };
    return rec;
  }
}

export type ChainResult = { ok: true; records: number; head: string } | { ok: false; line: number; reason: string };

/** Checks every link of a chain of audit lines; reports the first broken line. */
export function verifyChain(lines: string[], expected?: { records?: number; head?: string }): ChainResult {
  let prev = GENESIS;
  let n = 0;
  for (const line of lines) {
    n++;
    let rec: AuditRecord;
    try { rec = JSON.parse(line) as AuditRecord; } catch { return { ok: false, line: n, reason: "not valid JSON" }; }
    if (rec.v !== 1) return { ok: false, line: n, reason: "unknown record version" };
    if (rec.seq !== n) return { ok: false, line: n, reason: "sequence number out of order (a record was removed or inserted)" };
    if (rec.prev !== prev) return { ok: false, line: n, reason: "previous-hash mismatch (an earlier record was changed or removed)" };
    prev = sha256(line);
  }
  if (expected?.records !== undefined && expected.records !== lines.length) return { ok: false, line: lines.length, reason: "record count differs from the expected count (the tail was cut)" };
  if (expected?.head !== undefined && expected.head !== prev) return { ok: false, line: lines.length, reason: "head hash differs from the expected head" };
  return { ok: true, records: lines.length, head: prev };
}

/** Reads a sink and verifies its chain. */
export async function verifySink(sink: AuditSink, expected?: { records?: number; head?: string }): Promise<ChainResult> {
  return verifyChain(await sink.readAll(), expected);
}

/** Parses all lines of a sink into records. */
export async function readRecords(sink: AuditSink): Promise<AuditRecord[]> {
  return (await sink.readAll()).map((l) => JSON.parse(l) as AuditRecord);
}
