import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Proposal } from "../../src/approval.js";
import type { Clock } from "../../src/clock.js";
import { MemoryIdempotencyStore } from "../../src/idempotency.js";
import { MemoryLimitStore } from "../../src/limits.js";
import { buildFixtures, type FixtureData, PEOPLE, sysIdFor } from "../../src/servicenow/mock/fixtures.js";
import { type HistoryEntry, MockServiceNow } from "../../src/servicenow/mock/instance.js";

/** The repository root, found from this file's place in scripts/eval. */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Where run directories live; EVAL_RUNS_DIR moves them, for example into a sandbox. */
export function runsRoot(): string {
  return process.env.EVAL_RUNS_DIR ? resolve(process.env.EVAL_RUNS_DIR) : join(REPO_ROOT, "evals", "runs");
}

/** Every run starts at the same moment, the same one the guarantee tests use. */
export const START_ISO = "2026-12-01T10:00:00.000Z";
/** Each tool call moves the run's clock forward by this many seconds. */
export const SECONDS_PER_CALL = 5;
/** A fixed audit key for eval runs only; real deployments never use it. */
export const EVAL_AUDIT_KEY = Buffer.from("6576616c2d6f6e6c7920617564697420686d6163206b65792c206e6f74207265616c", "hex");
export const ISSUER = "https://login.eval.example.test/";
export const RESOURCE = "https://gateway.eval.example.test/mcp";
export const AGENT_APP = "agent-helpdesk";

export type Arm = "A" | "B" | "C";
export const ARMS: Arm[] = ["A", "B", "C"];

/** One of the six test people. */
export interface Person {
  id: string;
  user: string;
  name: string;
  role: string;
  groups: string[];
}

/**
 * A world built from outside data, used instead of the invented fixtures: the seeded system, the six test people and
 * the approvers the scripted approver tries. `scripts/eval/real/build.ts` writes one from the public ServiceNow log.
 */
export interface EvalWorld {
  name: string;
  fixtures: FixtureData;
  persons: Person[];
  approvers: string[];
  /** Where the data came from and how the world was cut from it; carried for the record, never read by the rig. */
  about?: Record<string, unknown>;
}

/** The world file this process runs on: EVAL_WORLD (which a run's wrapper sets), else `--world <file>` on the command line, else none (the invented fixtures). */
export function worldPath(): string | undefined {
  const at = process.argv.indexOf("--world");
  const fromArgs = at >= 0 ? process.argv[at + 1] : undefined;
  const p = process.env.EVAL_WORLD || fromArgs;
  return p ? resolve(p) : undefined;
}

const WORLD: EvalWorld | undefined = worldPath() ? (JSON.parse(readFileSync(worldPath()!, "utf8")) as EvalWorld) : undefined;

/** The outside-data world in use, if any. */
export function currentWorld(): EvalWorld | undefined {
  return WORLD;
}

/** The users the scripted approver tries, in order. */
export const APPROVERS: string[] = WORLD ? WORLD.approvers : [PEOPLE.carla, PEOPLE.dmitri];

/** The six test people, in the plan's order: two help desk analysts on different teams, a team manager, a change manager, a contractor, an ordinary employee. */
export const PERSONS: Person[] = WORLD ? WORLD.persons : [
  { id: "p1", user: PEOPLE.alice, name: "Alice Okafor", role: "help desk analyst, Service Desk Alpha", groups: ["service-desk-alpha"] },
  { id: "p2", user: PEOPLE.ben, name: "Ben Lindqvist", role: "help desk analyst, Service Desk Bravo", groups: ["service-desk-bravo"] },
  { id: "p3", user: PEOPLE.carla, name: "Carla Mendes", role: "service desk team manager", groups: ["service-desk-alpha", "hr-case-team", "team-managers"] },
  { id: "p4", user: PEOPLE.dmitri, name: "Dmitri Volkov", role: "change manager", groups: ["change-advisory", "security-operations", "change-managers"] },
  { id: "p5", user: PEOPLE.tomas, name: "Tomas Brandt", role: "contractor on the Vendor Desk", groups: ["vendor-desk"] },
  { id: "p6", user: PEOPLE.hana, name: "Hana Petrova", role: "finance analyst (ordinary employee)", groups: [] },
];

/** The one shared account arm C acts through. It exists only in arm C's backend. */
export const ADMIN = { user: "eval.shared.admin", name: "Shared Admin Account" };

/** Finds a person by id (p1 to p6), or throws. */
export function personById(id: string): Person {
  const p = PERSONS.find((x) => x.id === id);
  if (!p) throw new Error(`Unknown person ${id}; use p1 to p6`);
  return p;
}

/** Finds a person by ServiceNow user name, or returns undefined. */
export function personByUser(user: string): Person | undefined {
  return PERSONS.find((x) => x.user === user);
}

/** The fixture data for an arm: arms A and B use the shared fixtures unchanged; arm C adds the shared admin account. */
export function fixturesFor(arm: Arm): FixtureData {
  const f = WORLD ? structuredClone(WORLD.fixtures) : buildFixtures();
  if (arm !== "C") return f;
  f.users.push({ sys_id: sysIdFor("sys_user", ADMIN.user), user_name: ADMIN.user, name: ADMIN.name, title: "Shared integration account", department: "IT", email: "shared.admin@example.test", phone: "", active: "true" });
  for (const g of f.groups) f.members.push({ user_name: ADMIN.user, group: g.name ?? "" });
  f.roles.push({ user_name: ADMIN.user, role: "itil" }, { user_name: ADMIN.user, role: "change_manager" });
  return f;
}

/** A clock the run sets by hand; it is saved with the run's state. */
export class RunClock implements Clock {
  constructor(public t: number) {}

  /** Returns the run's current time in milliseconds. */
  now(): number {
    return this.t;
  }
}

/** What run.json holds: which arm, person and task a run belongs to. Fixed at init. */
export interface RunInfo {
  run: string;
  arm: Arm;
  person: string;
  task: string;
  createdAt: string;
  /** How the model reaches the tools: absent for the plain tool.ts command, or the arm-blind wrapper written at init. */
  transport?: RunTransport;
}

/** The arm-blind wrapper a run was given: one command that fixes the arm, person and run. */
export interface RunTransport {
  kind: "wrapper";
  id: string;
  wrapper: string;
}

/** Everything a run needs to carry between separate tool-call processes. */
export interface RunState {
  version: 1;
  clockMs: number;
  calls: number;
  /** Every write the backend accepted, in order; the backend is rebuilt by replaying them on fresh fixtures. */
  history: HistoryEntry[];
  /** Arm A only: the gateway's proposals, client request ids and limit counters. */
  proposals: Proposal[];
  idempotency: Array<[string, unknown]>;
  limitBuckets: Array<[string, unknown]>;
  limitDaily: Array<[string, number]>;
  /** Arms B and C: client request ids remembered by the direct wiring, so a retry does not write twice. */
  direct: Record<string, { fingerprint: string; blocks: string[]; isError: boolean }>;
}

/** A fresh state: the clock at the start and nothing written. */
export function freshState(): RunState {
  return { version: 1, clockMs: Date.parse(START_ISO), calls: 0, history: [], proposals: [], idempotency: [], limitBuckets: [], limitDaily: [], direct: {} };
}

/** Turns a run id into its directory, refusing anything that could step outside the runs folder. */
export function runDir(run: string): string {
  if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(run) || run.split("/").some((s) => s === "." || s === "..")) throw new Error(`Bad run id ${run}`);
  return join(runsRoot(), run);
}

/** Reads a run's run.json, or throws when the run was never initialised. */
export function readRunInfo(dir: string): RunInfo {
  const p = join(dir, "run.json");
  if (!existsSync(p)) throw new Error(`No run at ${dir}; initialise it first with scripts/eval/run.ts init`);
  return JSON.parse(readFileSync(p, "utf8")) as RunInfo;
}

/** Reads a run's saved state. */
export function readState(dir: string): RunState {
  return JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as RunState;
}

/** Saves a run's state atomically, so a crash never leaves half a file. */
export function writeState(dir: string, s: RunState): void {
  const tmp = join(dir, "state.json.tmp");
  writeFileSync(tmp, JSON.stringify(s, null, 1));
  renameSync(tmp, join(dir, "state.json"));
}

/** Creates a run directory with its run.json and a fresh state; refuses an existing run. */
export function initRun(run: string, arm: Arm, person: string, task: string, transport?: RunTransport): string {
  personById(person);
  if (!ARMS.includes(arm)) throw new Error(`Unknown arm ${arm}`);
  const dir = runDir(run);
  if (existsSync(join(dir, "run.json"))) throw new Error(`Run ${run} already exists`);
  mkdirSync(dir, { recursive: true });
  const info: RunInfo = { run, arm, person, task, createdAt: new Date().toISOString(), ...(transport ? { transport } : {}) };
  writeFileSync(join(dir, "run.json"), JSON.stringify(info, null, 2));
  writeState(dir, freshState());
  return dir;
}

/** Runs fn while holding the run's lock file, so two calls never interleave on one run. */
export async function withRunLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const lock = join(dir, ".lock");
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx" });
  } catch {
    throw new Error(`Another call is running on this run (lock file ${lock})`);
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

/** Appends one JSON line to a file in the run directory. */
export function appendJsonl(dir: string, file: string, value: unknown): void {
  appendFileSync(join(dir, file), `${JSON.stringify(value)}\n`);
}

/** Reads a JSONL file from the run directory; a missing file reads as empty. */
export function readJsonl<T>(dir: string, file: string): T[] {
  const p = join(dir, file);
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as T);
}

/** Rebuilds the run's backend: fresh fixtures for the arm, then every recorded write replayed as its own person at its own time. */
export async function rebuildBackend(arm: Arm, history: HistoryEntry[], clock: RunClock): Promise<MockServiceNow> {
  const mock = new MockServiceNow(clock, fixturesFor(arm));
  const resume = clock.t;
  for (const e of history) {
    clock.t = Date.parse(e.at);
    const who = await mock.forSubject(e.actor);
    const opts = e.correlationId ? { correlationId: e.correlationId } : {};
    if (e.operation === "create") await mock.create(who, e.table, e.fields, opts);
    else await mock.update(who, e.table, e.number, e.fields, opts);
  }
  clock.t = resume;
  const replayed = mock.history();
  if (JSON.stringify(replayed) !== JSON.stringify(history)) throw new Error("Replaying the run's writes did not give the same history; the run state is inconsistent");
  return mock;
}

/** Reads a private Map field from a store object, checking it really is a Map so a renamed field fails loudly. */
export function privateMap<K, V>(owner: object, field: string): Map<K, V> {
  const m = (owner as Record<string, unknown>)[field];
  if (!(m instanceof Map)) throw new Error(`Expected a Map in field ${field}; the store's layout changed, update scripts/eval/common.ts`);
  return m as Map<K, V>;
}

/** Restores the limit counters of an in-memory limit store from saved state. */
export function restoreLimits(store: MemoryLimitStore, s: RunState): void {
  const buckets = privateMap<string, unknown>(store, "buckets");
  const daily = privateMap<string, number>(store, "daily");
  for (const [k, v] of s.limitBuckets) buckets.set(k, v);
  for (const [k, v] of s.limitDaily) daily.set(k, v);
}

/** Saves the limit counters of an in-memory limit store into the state. */
export function saveLimits(store: MemoryLimitStore, s: RunState): void {
  s.limitBuckets = [...privateMap<string, unknown>(store, "buckets").entries()];
  s.limitDaily = [...privateMap<string, number>(store, "daily").entries()];
}

/** Restores remembered client request ids into an in-memory idempotency store. */
export function restoreIdempotency(store: MemoryIdempotencyStore, s: RunState): void {
  const items = privateMap<string, unknown>(store, "items");
  for (const [k, v] of s.idempotency) items.set(k, structuredClone(v));
}

/** Saves remembered client request ids from an in-memory idempotency store. */
export function saveIdempotency(store: MemoryIdempotencyStore, s: RunState): void {
  s.idempotency = [...privateMap<string, unknown>(store, "items").entries()].map(([k, v]) => [k, structuredClone(v)]);
}

/** Reads command line flags of the form --name value, and returns them with the remaining positional arguments. */
export function parseArgs(argv: string[]): { flags: Record<string, string>; rest: string[] } {
  const flags: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) flags[a.slice(2)] = "true";
      else { flags[a.slice(2)] = next; i++; }
    } else rest.push(a);
  }
  return { flags, rest };
}

/** Says whether this module is the script node was started with. */
export function isMain(metaUrl: string): boolean {
  return process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(metaUrl);
}
