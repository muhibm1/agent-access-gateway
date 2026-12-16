import { parseAuditKey } from "./auditkey.js";
import { loadRulebook } from "./rulebook.js";
import { loadJiraAccounts } from "./jira/identity.js";
import { poolSettings } from "./store/db.js";
import { DEFAULT_RETENTION, type RetentionWindows } from "./store/retention.js";
import { ConfigError, decodeKey, readSecretFile } from "./secretfile.js";

export { ConfigError } from "./secretfile.js";

/** How the gateway gets a ServiceNow credential for each person. */
export type IdentitySettings =
  | {
      kind: "token-exchange";
      tokenEndpoint: string;
      clientId: string;
      /** Read from a file. */
      clientSecret: string;
      clientAuth: "basic" | "post";
      /** The ServiceNow resource the exchanged token is for. */
      audience: string;
      scope?: string;
    }
  | {
      kind: "linked-account";
      tokenEndpoint: string;
      revocationEndpoint?: string;
      clientId: string;
      clientSecret: string;
      clientAuth: "basic" | "post";
      /** The 32 byte key that encrypts the stored refresh tokens, read from a file. */
      linkKey: Buffer;
      /** The file where the encrypted refresh tokens are kept. */
      linkStoreFile: string;
      scope?: string;
    };

export type ServiceNowSettings =
  | { mode: "mock" }
  | { mode: "rest"; instanceUrl: string; timeoutMs: number; writeTimeoutMs: number; historyTable?: string; writeCheckPath?: string; identity: IdentitySettings };

/** Jira Cloud as a second system behind the same rulebook. Off unless JIRA_MODE=rest. */
export type JiraSettings =
  | { mode: "off" }
  | { mode: "rest"; siteUrl: string; accountsFile: string; timeoutMs: number; writeTimeoutMs: number };

/** Everything the gateway needs to start, typed. */
export interface GatewaySettings {
  issuer: string;
  /** This gateway's resource id. */
  resource: string;
  jwksUrl: string;
  allowedApps: string[];
  publicUrl?: string;
  port: number;
  host: string;
  auditFile: string;
  /** The audit chain key, read from a file. */
  auditKey: Buffer;
  servicenow: ServiceNowSettings;
  /** Jira Cloud, when turned on; its calls go through the same rulebook, approvals, limits and audit. */
  jira?: JiraSettings;
  /** The shared Postgres database. Without it every store is in this process's memory. */
  database?: DatabaseSettings;
  /**
   * Where the audit stream for the customer's log system goes. With a database the audit table is the record and this
   * is a copy; without one the file is the record itself. stdout needs a database.
   */
  auditExport: "file" | "stdout";
  /** The rulebook file, when one is mounted in place of the rulebook shipped with the gateway. Checked at start. */
  rulebookPath?: string;
  /** How long the retention job keeps each kind of shared state, and how often it runs. Used only with a database. */
  retention: RetentionWindows & { intervalSeconds: number };
  /** Agent memory (GATEWAY_MEMORY=on). Off unless turned on. */
  memory?: boolean;
  /**
   * The ServiceNow deletion feed for memory: a file holding the Authorization header value for a login that can read
   * sys_audit_delete, and how often to sweep. Only with memory on and the REST ServiceNow client.
   */
  memoryDeletionFeed?: { authFile: string; intervalSeconds: number };
  /** Preloaded knowledge (GATEWAY_KNOWLEDGE_PRELOAD=on). Off unless turned on. */
  knowledge?: { maxTokens: number; stableSeconds: number; refreshSeconds: number };
}

/** Where the shared state lives. */
export interface DatabaseSettings {
  /** A postgres:// address with no password in it. */
  url: string;
  /** Read from a file. */
  password?: string;
  connectTimeoutMs: number;
  statementTimeoutMs: number;
}

/** Secrets that must never be given as plain environment variables; each has a *_FILE setting instead. */
const INLINE_SECRETS = ["GATEWAY_AUDIT_KEY", "IDP_CLIENT_SECRET", "LINK_KEY", "SERVICENOW_ADMIN_TOKEN", "SERVICENOW_CLIENT_SECRET", "GATEWAY_DATABASE_PASSWORD", "PGPASSWORD"];

/** Collects every problem found, so one run of the loader reports them all. */
export class Reader {
  readonly problems: string[] = [];

  constructor(private readonly env: NodeJS.ProcessEnv) {}

  /** A required setting. */
  req(name: string): string {
    const v = this.env[name]?.trim();
    if (!v) { this.problems.push(`${name} is required.`); return ""; }
    return v;
  }

  /** An optional setting. */
  opt(name: string): string | undefined {
    const v = this.env[name]?.trim();
    return v ? v : undefined;
  }

  /** A whole number within a range, with a default. */
  int(name: string, dflt: number, min: number, max: number): number {
    const v = this.opt(name);
    if (v === undefined) return dflt;
    if (!/^\d{1,9}$/.test(v) || Number(v) < min || Number(v) > max) { this.problems.push(`${name} must be a whole number from ${min} to ${max}.`); return dflt; }
    return Number(v);
  }

  /** An https address with no credentials in it. */
  https(name: string, value: string): string {
    if (!value) return value;
    try {
      const u = new URL(value);
      if (u.protocol !== "https:") this.problems.push(`${name} must be an https address.`);
      else if (u.username || u.password) this.problems.push(`${name} must not carry credentials in the address.`);
    } catch {
      this.problems.push(`${name} is not a valid address.`);
    }
    return value;
  }

  /** The content of the secret file named by NAME_FILE, or an empty value after noting the problem. */
  secret(name: string): string {
    const setting = `${name}_FILE`;
    const path = this.opt(setting);
    if (!path) { this.problems.push(`${setting} is required: name a file that holds the secret.`); return ""; }
    try {
      return readSecretFile(path, setting);
    } catch (e) {
      this.problems.push(e instanceof ConfigError ? e.message : `${setting}: the secret file cannot be read.`);
      return "";
    }
  }

  /** Runs a check that throws a ConfigError and turns the failure into a noted problem. */
  attempt<T>(fallback: T, f: () => T): T {
    try { return f(); } catch (e) {
      this.problems.push(e instanceof Error ? e.message : "A setting is not valid.");
      return fallback;
    }
  }
}

/**
 * Reads every setting from the environment and mounted secret files into one typed object. Plain settings come from
 * the environment; secrets come only from files named by *_FILE settings, and a secret given directly in the
 * environment is refused. A missing or unreadable secret file, a file anyone else on the machine can access (any
 * permission for "other" users), a key of the wrong size and any missing required setting stop the start. All problems found are
 * reported together. Error messages name settings and paths, never secret values.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewaySettings {
  const r = new Reader(env);
  for (const name of INLINE_SECRETS) {
    if (env[name]) r.problems.push(`${name} is set in the environment. Secrets are read only from files: use ${name}_FILE and mount the secret as a file.`);
  }
  const issuer = r.https("GATEWAY_ISSUER", r.req("GATEWAY_ISSUER"));
  const resource = r.req("GATEWAY_RESOURCE");
  const jwksUrl = r.https("GATEWAY_JWKS_URL", r.req("GATEWAY_JWKS_URL"));
  const allowedApps = r.req("GATEWAY_ALLOWED_APPS").split(",").map((s) => s.trim()).filter(Boolean);
  const publicUrl = r.opt("GATEWAY_PUBLIC_URL");
  const port = r.int("PORT", 8787, 1, 65535);
  const host = r.opt("HOST") ?? "127.0.0.1";
  const auditFile = r.opt("GATEWAY_AUDIT_FILE") ?? "audit/audit.jsonl";
  const auditKey = r.attempt(Buffer.alloc(0), () => { const t = r.secret("GATEWAY_AUDIT_KEY"); return t ? parseAuditKey(t) : Buffer.alloc(0); });

  const mode = r.opt("SERVICENOW_MODE") ?? "mock";
  let servicenow: ServiceNowSettings = { mode: "mock" };
  if (mode !== "mock" && mode !== "rest") r.problems.push("SERVICENOW_MODE must be mock or rest.");
  if (mode === "rest") {
    const instanceUrl = r.https("SERVICENOW_INSTANCE_URL", r.req("SERVICENOW_INSTANCE_URL"));
    const timeoutMs = r.int("SERVICENOW_TIMEOUT_MS", 10_000, 100, 120_000);
    const writeTimeoutMs = r.int("SERVICENOW_WRITE_TIMEOUT_MS", 15_000, 100, 120_000);
    const historyTable = r.opt("SERVICENOW_HISTORY_TABLE");
    if (historyTable !== undefined && !/^[a-z][a-z0-9_]{0,79}$/.test(historyTable)) r.problems.push("SERVICENOW_HISTORY_TABLE is not a valid table name.");
    const writeCheckPath = r.opt("SERVICENOW_WRITE_CHECK_PATH");
    if (writeCheckPath !== undefined && !/^\/api\/[a-z0-9_]{1,40}(\/[a-z0-9_]{1,40}){1,4}$/.test(writeCheckPath)) r.problems.push("SERVICENOW_WRITE_CHECK_PATH is not a valid scripted REST path.");
    const kind = r.req("SERVICENOW_IDENTITY");
    const clientAuth = (r.opt("IDP_CLIENT_AUTH") ?? "basic") as "basic" | "post";
    if (clientAuth !== "basic" && clientAuth !== "post") r.problems.push("IDP_CLIENT_AUTH must be basic or post.");
    const tokenEndpoint = r.https("IDP_TOKEN_ENDPOINT", r.req("IDP_TOKEN_ENDPOINT"));
    const clientId = r.req("IDP_CLIENT_ID");
    const clientSecret = r.secret("IDP_CLIENT_SECRET");
    const scope = r.opt("IDP_SCOPE");
    let identity: IdentitySettings | undefined;
    if (kind === "token-exchange") {
      identity = { kind, tokenEndpoint, clientId, clientSecret, clientAuth, audience: r.req("SERVICENOW_AUDIENCE"), ...(scope ? { scope } : {}) };
    } else if (kind === "linked-account") {
      const revocation = r.opt("IDP_REVOCATION_ENDPOINT");
      if (revocation) r.https("IDP_REVOCATION_ENDPOINT", revocation);
      const linkKey = r.attempt(Buffer.alloc(0), () => { const t = r.secret("LINK_KEY"); return t ? decodeKey(t, 32, "LINK_KEY_FILE") : Buffer.alloc(0); });
      identity = { kind, tokenEndpoint, clientId, clientSecret, clientAuth, linkKey, linkStoreFile: r.req("LINK_STORE_FILE"), ...(revocation ? { revocationEndpoint: revocation } : {}), ...(scope ? { scope } : {}) };
    } else if (kind) {
      r.problems.push("SERVICENOW_IDENTITY must be token-exchange or linked-account.");
    }
    if (identity) servicenow = { mode: "rest", instanceUrl, timeoutMs, writeTimeoutMs, ...(historyTable ? { historyTable } : {}), ...(writeCheckPath ? { writeCheckPath } : {}), identity };
  }

  let database: DatabaseSettings | undefined;
  const dbUrl = r.opt("GATEWAY_DATABASE_URL");
  if (dbUrl) {
    try {
      const u = new URL(dbUrl);
      if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") r.problems.push("GATEWAY_DATABASE_URL must be a postgres:// address.");
      if (u.password) r.problems.push("GATEWAY_DATABASE_URL must not carry a password: use GATEWAY_DATABASE_PASSWORD_FILE.");
    } catch {
      r.problems.push("GATEWAY_DATABASE_URL is not a valid address.");
    }
    if (!r.problems.some((p) => p.startsWith("GATEWAY_DATABASE_URL"))) {
      try { poolSettings({ connectionString: dbUrl }); } catch (e) { r.problems.push(`GATEWAY_DATABASE_URL: ${(e as Error).message}`); }
    }
    const passwordFile = r.opt("GATEWAY_DATABASE_PASSWORD_FILE");
    const password = passwordFile ? r.secret("GATEWAY_DATABASE_PASSWORD") : undefined;
    const connectTimeoutMs = r.int("GATEWAY_DATABASE_CONNECT_TIMEOUT_MS", 5_000, 100, 60_000);
    const statementTimeoutMs = r.int("GATEWAY_DATABASE_STATEMENT_TIMEOUT_MS", 10_000, 100, 120_000);
    database = { url: dbUrl, ...(password ? { password } : {}), connectTimeoutMs, statementTimeoutMs };
  }

  const auditExport = (r.opt("GATEWAY_AUDIT_EXPORT") ?? "file") as "file" | "stdout";
  if (auditExport !== "file" && auditExport !== "stdout") r.problems.push("GATEWAY_AUDIT_EXPORT must be file or stdout.");
  else if (auditExport === "stdout" && !database) r.problems.push("GATEWAY_AUDIT_EXPORT=stdout needs GATEWAY_DATABASE_URL: without the database the audit file is the only record.");
  const retention = {
    sessionsSeconds: r.int("GATEWAY_RETAIN_SESSIONS_SECONDS", DEFAULT_RETENTION.sessionsSeconds, 3600, 365 * 86_400),
    countersSeconds: r.int("GATEWAY_RETAIN_COUNTERS_SECONDS", DEFAULT_RETENTION.countersSeconds, 86_400, 365 * 86_400),
    idempotencySeconds: r.int("GATEWAY_RETAIN_IDEMPOTENCY_SECONDS", DEFAULT_RETENTION.idempotencySeconds, 86_400, 365 * 86_400),
    proposalsSeconds: r.int("GATEWAY_RETAIN_PROPOSALS_SECONDS", DEFAULT_RETENTION.proposalsSeconds, 86_400, 3650 * 86_400),
    intervalSeconds: r.int("GATEWAY_RETENTION_INTERVAL_SECONDS", 3600, 60, 86_400),
  };

  const jiraMode = r.opt("JIRA_MODE") ?? "off";
  let jira: JiraSettings = { mode: "off" };
  if (jiraMode !== "off" && jiraMode !== "rest") r.problems.push("JIRA_MODE must be off or rest.");
  if (jiraMode === "rest") {
    const siteUrl = r.https("JIRA_SITE_URL", r.req("JIRA_SITE_URL"));
    const accountsFile = r.req("JIRA_ACCOUNTS_FILE");
    const timeoutMs = r.int("JIRA_TIMEOUT_MS", 10_000, 100, 120_000);
    const writeTimeoutMs = r.int("JIRA_WRITE_TIMEOUT_MS", 15_000, 100, 120_000);
    if (accountsFile) {
      try { loadJiraAccounts(accountsFile); } catch (e) { r.problems.push(e instanceof Error ? e.message : "JIRA_ACCOUNTS_FILE cannot be used."); }
    }
    jira = { mode: "rest", siteUrl, accountsFile, timeoutMs, writeTimeoutMs };
  }

  const memoryMode = r.opt("GATEWAY_MEMORY") ?? "off";
  if (memoryMode !== "on" && memoryMode !== "off") r.problems.push("GATEWAY_MEMORY must be on or off.");

  const feedAuthFile = r.opt("GATEWAY_MEMORY_DELETION_FEED_AUTH_FILE");
  const sweepSeconds = r.int("GATEWAY_MEMORY_DELETION_SWEEP_SECONDS", 300, 30, 86_400);
  if (feedAuthFile) {
    if (memoryMode !== "on") r.problems.push("GATEWAY_MEMORY_DELETION_FEED_AUTH_FILE needs GATEWAY_MEMORY=on.");
    if (servicenow.mode !== "rest") r.problems.push("GATEWAY_MEMORY_DELETION_FEED_AUTH_FILE needs SERVICENOW_MODE=rest: the feed reads the instance's sys_audit_delete table.");
    try { readSecretFile(feedAuthFile, "GATEWAY_MEMORY_DELETION_FEED_AUTH_FILE"); } catch (e) { r.problems.push(e instanceof Error ? e.message : "GATEWAY_MEMORY_DELETION_FEED_AUTH_FILE cannot be used."); }
  }

  const preloadMode = r.opt("GATEWAY_KNOWLEDGE_PRELOAD") ?? "off";
  if (preloadMode !== "on" && preloadMode !== "off") r.problems.push("GATEWAY_KNOWLEDGE_PRELOAD must be on or off.");
  const knowledge = {
    maxTokens: r.int("GATEWAY_KNOWLEDGE_PRELOAD_MAX_TOKENS", 30_000, 1_000, 500_000),
    stableSeconds: r.int("GATEWAY_KNOWLEDGE_PRELOAD_STABLE_SECONDS", 3600, 0, 30 * 86_400),
    refreshSeconds: r.int("GATEWAY_KNOWLEDGE_PRELOAD_REFRESH_SECONDS", 900, 60, 86_400),
  };

  const rulebookPath = r.opt("GATEWAY_RULEBOOK_FILE");
  if (rulebookPath) {
    try { loadRulebook(rulebookPath); } catch (e) { r.problems.push(`GATEWAY_RULEBOOK_FILE: the rulebook cannot be used (${rulebookProblem(e)}).`); }
  }

  if (r.problems.length) throw new ConfigError(`The gateway cannot start:\n- ${r.problems.join("\n- ")}`);
  return {
    ...(rulebookPath ? { rulebookPath } : {}), issuer, resource, jwksUrl, allowedApps, ...(publicUrl ? { publicUrl } : {}), port, host, auditFile, auditKey, servicenow, jira, ...(database ? { database } : {}), auditExport, retention, ...(memoryMode === "on" ? { memory: true } : {}), ...(feedAuthFile ? { memoryDeletionFeed: { authFile: feedAuthFile, intervalSeconds: sweepSeconds } } : {}), ...(preloadMode === "on" ? { knowledge } : {}) };
}

/** Describes why a rulebook file failed to load, by kind only (a rulebook holds no secrets, but its text is not echoed). */
function rulebookProblem(e: unknown): string {
  const code = (e as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return "the file does not exist";
  if (code === "EACCES") return "the file cannot be read";
  if (e instanceof SyntaxError) return "the file is not valid JSON";
  return "it does not have the shape of a rulebook";
}
