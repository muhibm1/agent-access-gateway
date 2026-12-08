/** One record as the ServiceNow Table API returns it: every value is a string. */
export type Row = Record<string, string>;

/** Who a downstream call is made as. Real implementations carry whatever credential they need. */
export interface ActingIdentity {
  readonly subject: string;
}

/**
 * Turns the signed-in person's id into an identity the downstream system accepts.
 * The mock does this by name; a real implementation would exchange the person's token
 * (a later milestone) so the system of record sees the person, never a shared account.
 */
export interface DownstreamIdentity {
  /**
   * Returns the identity to act as for this person, or throws a ServiceNowError when there is none. `table` names the
   * table the identity is for, when the caller knows it, so a backend that fronts more than one system can pick the
   * right credential.
   */
  forSubject(subject: string, table?: string): Promise<ActingIdentity>;
}

export interface QuerySpec {
  /** Equality filters. Two special values mimic ServiceNow: "javascript:getMyGroups()" and "javascript:gs.getUserID()". */
  where?: Record<string, string>;
  /** Case-insensitive substring match against short description and description. */
  textContains?: string;
  limit?: number;
  offset?: number;
  /** Fields to return; others are dropped. */
  fields?: string[];
  /** Sort by sys_id, so paging through a table with offsets neither skips nor repeats rows on a live instance. */
  orderBySysId?: boolean;
}

export interface WriteOptions {
  /** A caller-chosen id stored with the write so a lost reply can be recognised later. */
  correlationId?: string;
}

/** Where an earlier write would be, when the caller knows: lets a backend look in one place instead of searching. */
export interface WriteHint {
  table?: string;
  recordId?: string;
}

export interface WriteResult {
  record: Row;
  /**
   * Position of this write in the system's history table, or null when the backend cannot say.
   * A real ServiceNow instance has no global write counter, so the REST client answers null unless a
   * history table is configured; the correlation id is then the key that joins audit to history.
   */
  historySeq: number | null;
}

/** An error from the system of record, carrying an HTTP-style status. */
export class ServiceNowError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "ServiceNowError";
  }
}

/**
 * No credential for this person can be had right now, but one may be later: their cached token has expired and no
 * request of theirs is running, or the identity provider is down. Callers must refuse and may try again.
 */
export class CredentialNeededError extends ServiceNowError {
  constructor(readonly reason: "no_inbound_token" | "identity_provider_unavailable") {
    super(401, "No downstream credential is available for this person right now");
    this.name = "CredentialNeededError";
  }
}

/** The small slice of the ServiceNow Table API the gateway uses. Every call names the person acting. */
export interface ServiceNowClient {
  /** Lists the records of a table the acting person may see. */
  query(who: ActingIdentity, table: string, spec: QuerySpec): Promise<Row[]>;
  /** Reads one record by sys_id or number; a record the person may not see answers 404. */
  get(who: ActingIdentity, table: string, idOrNumber: string): Promise<Row>;
  /** Creates a record as the acting person. */
  create(who: ActingIdentity, table: string, fields: Record<string, string>, opts?: WriteOptions): Promise<WriteResult>;
  /** Updates a record as the acting person. */
  update(who: ActingIdentity, table: string, idOrNumber: string, fields: Record<string, string>, opts?: WriteOptions): Promise<WriteResult>;
  /** Finds a write this person made earlier with the given correlation id, or null. The hint names the table and record when known. */
  findWriteByCorrelation(who: ActingIdentity, correlationId: string, hint?: WriteHint): Promise<WriteResult | null>;
  /**
   * Asks the system of record, as the acting person, whether an update would be allowed, without writing. Throws the
   * ServiceNowError the update itself would throw. Answers "unknown" when this backend has no way to ask. Optional:
   * without it the gateway cannot check before it queues a change for approval.
   */
  checkWrite?(who: ActingIdentity, table: string, idOrNumber: string, fields: Record<string, string>): Promise<"allowed" | "unknown">;
}
