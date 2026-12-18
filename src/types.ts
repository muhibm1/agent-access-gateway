/** The verified facts about the caller, taken from a checked token. The token itself is never kept. */
export interface CallerIdentity {
  /** The signed-in person's id (the token's `sub`). */
  subject: string;
  /** The groups the token says the person belongs to. */
  groups: string[];
  /** The agent application (client id) that is acting for the person. */
  agentApp: string;
  /** Scopes granted to this token. */
  scopes: string[];
}

export type Verdict = "allow" | "ask" | "deny";

/** Actions the rulebook knows about. Anything else is denied. */
export type Action =
  | "read"
  | "search"
  | "create"
  | "add_work_note"
  | "add_comment"
  | "update"
  | "transition"
  | "resolve"
  | "reassign"
  | "raise_priority_critical"
  | "delete"
  | "user_admin"
  | "bulk_update"
  | "whoami"
  | "remember"
  | "recall"
  | "erase_person";

export type TableName = "incident" | "kb_knowledge" | "change_request" | "sys_user" | "sys_user_group" | "sys_user_grmember" | "sys_user_has_role" | "sys_audit";

/** A request as the rulebook sees it. */
export interface RuleRequest {
  subject: string;
  groups: string[];
  agentApp: string;
  action: string;
  resource: {
    table: string;
    /** own, team, record or company. */
    scope?: string;
    recordId?: string;
    /** Field names (and values) a write would set. */
    changes?: Record<string, string>;
  };
}

export interface RuleDecision {
  verdict: Verdict;
  ruleId: string;
  rulebookVersion: string;
  /** Reply fields to keep when the rule trims results. */
  replyFields?: string[];
  /** True when the change counts against the person's daily cap. */
  countsAgainstCap?: boolean;
  /** Values the record must hold now, by field. The pipeline reads the record as the person and refuses the change otherwise. */
  currentAllow?: Record<string, string[]>;
  /** Short machine-readable reason. */
  reason?: string;
}
