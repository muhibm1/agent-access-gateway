import type { JWTVerifyGetKey } from "jose";
import type { ApproverSettings } from "./approver/config.js";
import { createApprover } from "./approver/server.js";
import { FileAuditSink, StdoutAuditSink } from "./audit.js";
import { buildServiceNow } from "./backend.js";
import type { Clock } from "./clock.js";
import type { GatewaySettings } from "./config.js";
import { createGateway, type Gateway } from "./gateway.js";
import { Logger } from "./log.js";
import { remoteKeys } from "./passcheck.js";
import type { DownstreamIdentity, ServiceNowClient } from "./servicenow/client.js";
import { type Database, migrate, openDatabase } from "./store/db.js";
import { sharedStores } from "./store/postgres.js";
import { scheduleRetention } from "./store/retention.js";
import { scheduleDeletionSweep, ServiceNowDeletionFeed } from "./memory/deletions.js";
import { readSecretFile } from "./secretfile.js";
import { systemClock } from "./clock.js";

/** Things a caller may supply instead of building them from settings; the entry points supply none. */
export interface RuntimeOverrides {
  keys?: JWTVerifyGetKey;
  servicenow?: ServiceNowClient & DownstreamIdentity;
  clock?: Clock;
  logger?: Logger;
}

/** A gateway core (rulebook, limits, approvals, audit) with its database, not yet listening. */
export interface Runtime {
  gateway: Gateway;
  db: Database | undefined;
}

/** Builds the gateway core from settings: opens and migrates the shared database when one is configured. */
export async function buildRuntime(settings: GatewaySettings, o: RuntimeOverrides = {}): Promise<Runtime> {
  const logger = o.logger ?? new Logger();
  let db: Database | undefined;
  if (settings.database) {
    const d = settings.database;
    db = await openDatabase({ connectionString: d.url, connectTimeoutMs: d.connectTimeoutMs, statementTimeoutMs: d.statementTimeoutMs, ...(d.password ? { password: d.password } : {}) });
    await migrate(db);
  }
  const gateway = createGateway({
    issuer: settings.issuer,
    resource: settings.resource,
    keys: o.keys ?? remoteKeys(settings.jwksUrl),
    // Readiness checks the provider's keys only when they are fetched from it.
    ...(o.keys ? {} : { jwksUrl: settings.jwksUrl }),
    allowedAgentApps: settings.allowedApps,
    auditKey: settings.auditKey,
    auditSink: settings.auditExport === "stdout" ? new StdoutAuditSink() : new FileAuditSink(settings.auditFile),
    servicenow: o.servicenow ?? buildServiceNow(settings),
    logger,
    ...(o.clock ? { clock: o.clock } : {}),
    ...(db ? { shared: sharedStores(db, o.clock ?? { now: () => Date.now() }, logger) } : {}),
    ...(settings.publicUrl ? { publicBaseUrl: settings.publicUrl } : {}),
    ...(settings.rulebookPath ? { rulebookPath: settings.rulebookPath } : {}),
    ...(settings.memory ? { memory: {} } : {}),
    ...(settings.knowledge ? { knowledge: settings.knowledge } : {}),
  });
  return { gateway, db };
}

/** Starts the retention job on the shared database, when there is one, with the configured windows. */
function retentionFor(settings: GatewaySettings, rt: Runtime, o: RuntimeOverrides): { stop(): Promise<void> } | undefined {
  if (!rt.db) return undefined;
  const { intervalSeconds, ...windows } = settings.retention;
  return scheduleRetention(rt.db, o.clock ?? systemClock, rt.gateway.logger, windows, intervalSeconds);
}

/**
 * Starts the memory deletion sweep when a feed is configured: deleted ServiceNow records are wiped from memory, not
 * only hidden. The credential file is read again at each sweep, so it can be rotated without a restart.
 */
function deletionSweepFor(settings: GatewaySettings, rt: Runtime, o: RuntimeOverrides): { stop(): Promise<void> } | undefined {
  const feed = settings.memoryDeletionFeed;
  const store = rt.gateway.memory?.store;
  if (!feed || !store || settings.servicenow.mode !== "rest") return undefined;
  const source = new ServiceNowDeletionFeed({
    baseUrl: settings.servicenow.instanceUrl,
    authorization: async () => readSecretFile(feed.authFile, "GATEWAY_MEMORY_DELETION_FEED_AUTH_FILE"),
    tables: ["incident", "kb_knowledge", "change_request"],
  });
  return scheduleDeletionSweep(source, store, rt.gateway.logger, feed.intervalSeconds, o.clock ?? systemClock);
}

/** Starts the MCP endpoint only. */
export async function runMcp(settings: GatewaySettings, o: RuntimeOverrides = {}): Promise<{ url: string; stop(): Promise<void> }> {
  const rt = await buildRuntime(settings, o);
  const { gateway, db } = rt;
  const { url } = await gateway.start(settings.port, settings.host);
  const retention = retentionFor(settings, rt, o);
  const sweep = deletionSweepFor(settings, rt, o);
  return { url, async stop() { await sweep?.stop(); await retention?.stop(); await gateway.stop(); await gateway.shared?.proposals.flush(); await db?.close(); } };
}

/**
 * Starts the approval page only. It needs the shared database: proposals are made by the MCP process, and a page
 * with its own memory would never see one.
 */
export async function runApprover(settings: GatewaySettings, approver: ApproverSettings, o: RuntimeOverrides & { oidcKeys?: JWTVerifyGetKey; secureCookies?: boolean } = {}): Promise<{ url: string; stop(): Promise<void> }> {
  if (!settings.database) throw new Error("The approval page needs GATEWAY_DATABASE_URL: it shares proposals with the MCP process through the database.");
  const rt = await buildRuntime(settings, o);
  const { gateway, db } = rt;
  const retention = retentionFor(settings, rt, o);
  const page = createApprover(gateway, {
    oidc: {
      issuer: approver.issuer, clientId: approver.clientId, clientSecret: approver.clientSecret,
      authorizationEndpoint: approver.authorizationEndpoint, tokenEndpoint: approver.tokenEndpoint, userinfoEndpoint: approver.userinfoEndpoint,
      keys: o.oidcKeys ?? remoteKeys(approver.jwksUrl), scope: approver.scope,
    },
    publicUrl: approver.publicUrl,
    secureCookies: o.secureCookies ?? true,
    reauthSeconds: approver.reauthSeconds,
    idleSeconds: approver.idleSeconds,
    absoluteSeconds: approver.absoluteSeconds,
    groupsRecheckSeconds: approver.groupsRecheckSeconds,
    ...(approver.loginStartsPerMinute !== undefined ? { loginStartLimit: { maxFailures: approver.loginStartsPerMinute, windowSeconds: 60 } } : {}),
    ...(approver.maxPendingLogins !== undefined ? { maxPendingLogins: approver.maxPendingLogins } : {}),
    ...(o.oidcKeys ? {} : { jwksUrl: approver.jwksUrl }),
  });
  const { url } = await page.listen(approver.port, approver.host);
  return { url, async stop() { await retention?.stop(); await page.close(); await gateway.shared?.proposals.flush(); await db?.close(); } };
}
