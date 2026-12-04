import type { JWTVerifyGetKey } from "jose";
import type { ApproverSettings } from "./approver/config.js";
import { createApprover } from "./approver/server.js";
import { FileAuditSink } from "./audit.js";
import { buildServiceNow } from "./backend.js";
import type { Clock } from "./clock.js";
import type { GatewaySettings } from "./config.js";
import { createGateway, type Gateway } from "./gateway.js";
import { Logger } from "./log.js";
import { remoteKeys } from "./passcheck.js";
import type { DownstreamIdentity, ServiceNowClient } from "./servicenow/client.js";
import { type Database, migrate, openDatabase } from "./store/db.js";
import { sharedStores } from "./store/postgres.js";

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
    db = await openDatabase({ connectionString: settings.database.url, ...(settings.database.password ? { password: settings.database.password } : {}) });
    await migrate(db);
  }
  const gateway = createGateway({
    issuer: settings.issuer,
    resource: settings.resource,
    keys: o.keys ?? remoteKeys(settings.jwksUrl),
    allowedAgentApps: settings.allowedApps,
    auditKey: settings.auditKey,
    auditSink: new FileAuditSink(settings.auditFile),
    servicenow: o.servicenow ?? buildServiceNow(settings),
    logger,
    ...(o.clock ? { clock: o.clock } : {}),
    ...(db ? { shared: sharedStores(db, o.clock ?? { now: () => Date.now() }, logger) } : {}),
    ...(settings.publicUrl ? { publicBaseUrl: settings.publicUrl } : {}),
  });
  return { gateway, db };
}

/** Starts the MCP endpoint only. */
export async function runMcp(settings: GatewaySettings, o: RuntimeOverrides = {}): Promise<{ url: string; stop(): Promise<void> }> {
  const { gateway, db } = await buildRuntime(settings, o);
  const { url } = await gateway.start(settings.port, settings.host);
  return { url, async stop() { await gateway.stop(); await gateway.shared?.proposals.flush(); await db?.close(); } };
}

/**
 * Starts the approval page only. It needs the shared database: proposals are made by the MCP process, and a page
 * with its own memory would never see one.
 */
export async function runApprover(settings: GatewaySettings, approver: ApproverSettings, o: RuntimeOverrides & { oidcKeys?: JWTVerifyGetKey; secureCookies?: boolean } = {}): Promise<{ url: string; stop(): Promise<void> }> {
  if (!settings.database) throw new Error("The approval page needs GATEWAY_DATABASE_URL: it shares proposals with the MCP process through the database.");
  const { gateway, db } = await buildRuntime(settings, o);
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
  });
  const { url } = await page.listen(approver.port, approver.host);
  return { url, async stop() { await page.close(); await gateway.shared?.proposals.flush(); await db?.close(); } };
}
