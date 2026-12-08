import type { ActingIdentity, DownstreamIdentity, QuerySpec, Row, ServiceNowClient, WriteHint, WriteOptions, WriteResult } from "../servicenow/client.js";
import { ServiceNowError } from "../servicenow/client.js";
import { JIRA_TABLE } from "./rest.js";

/**
 * Puts ServiceNow and Jira behind the one backend the gateway takes. Calls on the `jira_issue` table go to Jira with
 * the person's own Jira credential; every other table goes to ServiceNow exactly as before. The rulebook, approvals,
 * limits and audit sit in front of both, unchanged, so one set of rules covers both systems.
 */
export class RoutedBackend implements ServiceNowClient, DownstreamIdentity {
  constructor(
    private readonly servicenow: ServiceNowClient & DownstreamIdentity,
    private readonly jira: ServiceNowClient,
    private readonly jiraIdentity: DownstreamIdentity,
  ) {}

  /** Asks the system the table belongs to; a side that cannot ask answers "unknown", as if it had no check at all. */
  async checkWrite(who: ActingIdentity, table: string, idOrNumber: string, fields: Record<string, string>): Promise<"allowed" | "unknown"> {
    const side = this.side(table);
    return side.checkWrite ? side.checkWrite(who, table, idOrNumber, fields) : "unknown";
  }

  /**
   * Picks the credential by table. Without a table (an older caller), the ServiceNow identity is returned, and a Jira
   * call made with it is refused by the Jira client as unauthenticated: it never falls back to another account.
   */
  forSubject(subject: string, table?: string): Promise<ActingIdentity> {
    return table === JIRA_TABLE ? this.jiraIdentity.forSubject(subject, table) : this.servicenow.forSubject(subject, table);
  }

  query(who: ActingIdentity, table: string, spec: QuerySpec): Promise<Row[]> {
    return this.side(table).query(who, table, spec);
  }

  get(who: ActingIdentity, table: string, idOrNumber: string): Promise<Row> {
    return this.side(table).get(who, table, idOrNumber);
  }

  create(who: ActingIdentity, table: string, fields: Record<string, string>, opts?: WriteOptions): Promise<WriteResult> {
    return this.side(table).create(who, table, fields, opts);
  }

  update(who: ActingIdentity, table: string, idOrNumber: string, fields: Record<string, string>, opts?: WriteOptions): Promise<WriteResult> {
    return this.side(table).update(who, table, idOrNumber, fields, opts);
  }

  /** Looks in the system the hint names; with no table named, only ServiceNow is searched, as before. */
  findWriteByCorrelation(who: ActingIdentity, correlationId: string, hint?: WriteHint): Promise<WriteResult | null> {
    return this.side(hint?.table ?? "").findWriteByCorrelation(who, correlationId, hint);
  }

  private side(table: string): ServiceNowClient {
    if (typeof table !== "string") throw new ServiceNowError(400, "Invalid table name");
    return table === JIRA_TABLE ? this.jira : this.servicenow;
  }
}
