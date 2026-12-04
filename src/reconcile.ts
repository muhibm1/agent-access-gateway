import { type AuditRecord, type AuditSink, type ChainResult, verifyChain } from "./audit.js";

/** One write as the downstream system's own history records it. */
export interface DownstreamWrite {
  /** The history row's sequence number, which the gateway records as writeSeq. */
  seq: number;
  correlationId: string | null;
}

/** What comparing the audit record with the downstream history found. */
export interface Reconciliation {
  /** True when the chain is intact and every write and every audited write has its counterpart. */
  ok: boolean;
  chain: ChainResult;
  /** Downstream writes with no result record in the audit log: made outside the gateway, or never recorded. */
  unaudited: DownstreamWrite[];
  /** Result records naming a write the downstream history does not have. */
  missingDownstream: AuditRecord[];
}

/**
 * Compares the audit system of record (with a shared database, the audit table) with the downstream history: the
 * chain must verify, every downstream write must have a result record carrying its sequence number, and every result
 * record with a write sequence number must name a write that exists. A write recovered after a lost reply may have two
 * result records; that is not a discrepancy.
 */
export async function reconcile(audit: AuditSink, writes: DownstreamWrite[], key?: Buffer): Promise<Reconciliation> {
  const lines = await audit.readAll();
  const chain = verifyChain(lines, undefined, key);
  const records = lines.map((l) => JSON.parse(l) as AuditRecord);
  const results = records.filter((r) => r.stage === "result" && r.writeSeq !== null);
  const audited = new Set(results.map((r) => r.writeSeq));
  const known = new Set(writes.map((w) => w.seq));
  const unaudited = writes.filter((w) => !audited.has(w.seq));
  const missingDownstream = results.filter((r) => !known.has(r.writeSeq!));
  return { ok: chain.ok && unaudited.length === 0 && missingDownstream.length === 0, chain, unaudited, missingDownstream };
}
