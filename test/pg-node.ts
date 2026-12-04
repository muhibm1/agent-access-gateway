import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalJWKSet } from "jose";
import { type AuditSink, FileAuditSink } from "../src/audit.js";
import { ManualClock } from "../src/clock.js";
import { createGateway, type Gateway } from "../src/gateway.js";
import type { LimitConfig } from "../src/limits.js";
import { Logger } from "../src/log.js";
import type { DownstreamIdentity, ServiceNowClient } from "../src/servicenow/client.js";
import { MockServiceNow } from "../src/servicenow/mock/instance.js";
import { type Database, openDatabase } from "../src/store/db.js";
import { sharedStores } from "../src/store/postgres.js";
import { ALLOWED_APPS, ISSUER, RESOURCE, START, testKeys } from "./helpers.js";
import { freshDatabase, type TestDatabase } from "./pg.js";

const LIMITS: LimitConfig = {
  person: { capacity: 10_000, refillPerSecond: 1000 },
  app: { capacity: 10_000, refillPerSecond: 1000 },
  tool: { capacity: 10_000, refillPerSecond: 1000 },
  global: { capacity: 10_000, refillPerSecond: 1000 },
  dailyChangesPerPerson: 1000,
};

/** The parts several gateway processes share: one database, one audit export file, one ServiceNow and one clock. */
export interface World {
  test: TestDatabase;
  mock: MockServiceNow;
  clock: ManualClock;
  auditPath: string;
  dir: string;
  nodes: Node[];
  /** Stops every node, drops the database and removes the folder. */
  close(): Promise<void>;
}

/** One gateway process: its own pool, caches and owner ids. */
export interface Node {
  gw: Gateway;
  db: Database;
  logs: string[];
  stop(): Promise<void>;
}

/** Sets up a fresh database, audit folder, mock ServiceNow and clock for several gateway nodes. */
export async function sharedWorld(): Promise<World> {
  const test = await freshDatabase();
  const dir = mkdtempSync(join(tmpdir(), "aag-world-"));
  const clock = new ManualClock(START);
  const w: World = {
    test, mock: new MockServiceNow(clock), clock, auditPath: join(dir, "audit.jsonl"), dir, nodes: [],
    async close() {
      for (const n of w.nodes.splice(0)) await n.stop();
      await test.drop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return w;
}

export interface NodeOptions {
  limits?: Partial<LimitConfig>;
  /** Replaces the ServiceNow the node acts in, for example one that stalls after a write. */
  servicenow?: ServiceNowClient & DownstreamIdentity;
  /** Replaces the audit export sink. */
  exportSink?: AuditSink;
  /** Connects with this address instead of the database owner's. */
  url?: string;
}

/** Starts one more gateway node on the world's shared parts, as a separate process would be. */
export async function startNode(w: World, o: NodeOptions = {}): Promise<Node> {
  const keys = await testKeys();
  const db = o.url ? await openDatabase({ connectionString: o.url, max: 4 }) : await w.test.open(4);
  const logs: string[] = [];
  const logger = new Logger((l) => logs.push(l));
  const gw = createGateway({
    issuer: ISSUER, resource: RESOURCE, allowedAgentApps: ALLOWED_APPS, keys: createLocalJWKSet(keys.jwks),
    auditSink: o.exportSink ?? new FileAuditSink(w.auditPath), servicenow: o.servicenow ?? w.mock, clock: w.clock, logger,
    limits: { ...LIMITS, ...o.limits }, shared: sharedStores(db, w.clock, logger),
  });
  let stopped = false;
  const n: Node = { gw, db, logs, async stop() { if (stopped) return; stopped = true; await gw.shared?.proposals.flush().catch(() => undefined); await db.close(); } };
  w.nodes.push(n);
  return n;
}

/**
 * A ServiceNow that behaves like the mock until told to stall: then a write either lands and its reply never comes
 * ("after"), or never reaches ServiceNow at all ("before"). Stands in for a process that stops mid-write.
 */
export function stalling(mock: MockServiceNow): { servicenow: ServiceNowClient & DownstreamIdentity; stall: { mode: "none" | "before" | "after" } } {
  const stall = { mode: "none" as "none" | "before" | "after" };
  const never = new Promise<never>(() => undefined);
  const servicenow = new Proxy(mock, {
    get(target, key) {
      if (key === "create" || key === "update") {
        return async (...args: unknown[]) => {
          if (stall.mode === "before") return never;
          const out = await (Reflect.get(target, key) as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          if (stall.mode === "after") return never;
          return out;
        };
      }
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  }) as unknown as ServiceNowClient & DownstreamIdentity;
  return { servicenow, stall };
}

/** Waits until a condition holds, checking every few milliseconds, or fails after a while. */
export async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}
