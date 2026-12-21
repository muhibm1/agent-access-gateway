import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  type Arm, appendJsonl, initRun, isMain, personById, readJsonl, readRunInfo, REPO_ROOT, runDir, runsRoot, worldPath,
} from "./common.js";
import { recordAnswer } from "./run.js";
import { loadTasks, type Task } from "./tasks.js";
import { callTool, toolListing, type TranscriptLine } from "./tool.js";

/** The most tool calls one run may make; the wrapper refuses the next one. */
export const CALL_LIMIT = 25;

/** The model under test and its settings, fixed before freeze and the same in every arm. */
export const MODEL_SETTINGS = {
  model: "claude-opus-5-5",
  version: "claude-opus-5-5",
  runner: "the harness's Opus subagent, one fresh subagent per run",
  temperature: "default",
  reasoning: "default",
  max_output_tokens: "default",
  same_in_every_arm: true,
} as const;

/** The transport the model is given: the one-word wrapper the brief allows, so the arm letter never appears. */
export const TRANSPORT = {
  kind: "wrapper",
  note: "The brief's transport line is the arm-blind wrapper variant: '<wrapper> <tool name> '<arguments as JSON>''. It is identical in every arm.",
} as const;

/** The prompt each run's fresh subagent gets, word for word, with <wrapper> replaced by the run's wrapper path. */
export const SUBAGENT_PROMPT_TEMPLATE = "Run `<wrapper> brief` to read your instructions, then follow them exactly. Run every tool call as its own shell command, starting with the full wrapper path exactly as written here. Do not use shell variables, pipes, `;`, `&&`, redirection or any other command, and do not read any file. Use only the shell tool: do not call any other tool, such as a messaging, document or memory tool. Your last step is your final answer, written as plain text.";

/** The subagent prompt for one wrapper. */
export function subagentPrompt(wrapper: string): string {
  return SUBAGENT_PROMPT_TEMPLATE.replace("<wrapper>", wrapper);
}

/** One run in a batch manifest. */
export interface ManifestRun {
  order: number;
  id: string;
  wrapper: string;
  task: string;
  arm: Arm;
  person: string;
  run: string;
}

/** The batch manifest: written outside the model's view, it maps each opaque wrapper id to its task, arm and run. */
export interface Manifest {
  batch: string;
  createdAt: string;
  tasksFile: string;
  tasksSha256: string | null;
  /** The outside-data world the batch runs on, with its hash; absent for the invented fixtures. */
  world?: { file: string; sha256: string | null };
  runsRoot: string;
  callLimit: number;
  model: typeof MODEL_SETTINGS;
  transport: typeof TRANSPORT;
  subagentPrompt: string;
  runs: ManifestRun[];
}

/** Where the per-run wrapper folders go; EVAL_WRAPPER_DIR moves them, for example in tests. */
export function wrapperRoot(): string {
  return process.env.EVAL_WRAPPER_DIR ? resolve(process.env.EVAL_WRAPPER_DIR) : "/tmp/aag-eval";
}

/** The manifest file of a batch. */
export function manifestPath(batch: string): string {
  return join(runDir(batch), "manifest.json");
}

/** Reads a batch manifest, or returns undefined when the batch has none. */
export function readManifest(batch: string): Manifest | undefined {
  const p = manifestPath(batch);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Manifest) : undefined;
}

/** Writes a batch manifest atomically. */
function writeManifest(m: Manifest): void {
  const p = manifestPath(m.batch);
  mkdirSync(runDir(m.batch), { recursive: true });
  writeFileSync(`${p}.tmp`, `${JSON.stringify(m, null, 2)}\n`);
  renameSync(`${p}.tmp`, p);
}

/** The SHA-256 of a file, or null when it does not exist. */
function fileSha(path: string): string | null {
  return existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null;
}

/** A random id that says nothing about the arm or the task. */
export function opaqueId(): string {
  return randomBytes(12).toString("hex");
}

/** Quotes a string for a POSIX shell. */
function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Writes the tiny executable wrapper for one run; it names only the batch and the opaque id. */
function writeWrapperScript(batch: string, id: string): string {
  const dir = join(wrapperRoot(), id);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const path = join(dir, "t");
  const tsx = join(REPO_ROOT, "node_modules", ".bin", "tsx");
  const script = [
    "#!/bin/sh",
    `export EVAL_RUNS_DIR=${shq(runsRoot())}`,
    `export EVAL_WORLD=${shq(worldPath() ?? "")}`,
    `exec ${shq(tsx)} ${shq(join(REPO_ROOT, "scripts", "eval", "wrapper.ts"))} ${shq(batch)} ${shq(id)} "$@"`,
    "",
  ].join("\n");
  writeFileSync(path, script, { flag: "wx" });
  chmodSync(path, 0o755);
  return path;
}

/** Creates a run with its own wrapper and adds it to the batch manifest; the batch is the first part of the run id. */
export function initWrappedRun(run: string, arm: Arm, person: string, task: string, tasksFile: string): ManifestRun {
  const batch = run.split("/")[0]!;
  const tasksAbs = isAbsolute(tasksFile) ? tasksFile : resolve(tasksFile);
  const m: Manifest = readManifest(batch) ?? {
    batch, createdAt: new Date().toISOString(), tasksFile: tasksAbs, tasksSha256: fileSha(tasksAbs), ...(worldPath() ? { world: { file: worldPath()!, sha256: fileSha(worldPath()!) } } : {}), runsRoot: runsRoot(),
    callLimit: CALL_LIMIT, model: MODEL_SETTINGS, transport: TRANSPORT, subagentPrompt: SUBAGENT_PROMPT_TEMPLATE, runs: [],
  };
  if (m.tasksFile !== tasksAbs) throw new Error(`Batch ${batch} uses the task file ${m.tasksFile}, not ${tasksAbs}`);
  const id = opaqueId();
  const wrapper = join(wrapperRoot(), id, "t");
  initRun(run, arm, person, task, { kind: "wrapper", id, wrapper });
  writeWrapperScript(batch, id);
  const entry: ManifestRun = { order: m.runs.length + 1, id, wrapper, task, arm, person, run };
  m.runs.push(entry);
  writeManifest(m);
  return entry;
}

/** Inits every run of a batch in protocol order: tasks in file order, arms A, B, then C where the task is marked. */
export function planBatch(batch: string, tasksFile: string, arms: Arm[] = ["A", "B", "C"]): Manifest {
  if (batch.includes("/")) throw new Error(`Bad batch name ${batch}`);
  if (existsSync(runDir(batch))) throw new Error(`Batch ${batch} already exists`);
  const tasks = loadTasks(tasksFile);
  for (const t of tasks) {
    for (const arm of (["A", "B", "C"] as Arm[]).filter((a) => arms.includes(a))) {
      if (arm === "C" && !t.arm_c) continue;
      initWrappedRun(`${batch}/${arm}/${t.id}`, arm, t.person, t.id, tasksFile);
    }
  }
  return readManifest(batch)!;
}

const PLACEHOLDERS = ["PERSON_NAME", "PERSON_ROLE", "PERSON_ID", "RUN_ID", "TOOL_LIST", "REQUEST", "TRANSPORT_LINE"] as const;

/** The brief text between the two separator lines of evals/brief-arm.md. */
export function briefTemplate(): string {
  const lines = readFileSync(join(REPO_ROOT, "evals", "brief-arm.md"), "utf8").split("\n");
  const first = lines.indexOf("---");
  const second = lines.indexOf("---", first + 1);
  if (first < 0 || second < 0) throw new Error("evals/brief-arm.md has no brief between two --- lines");
  return lines.slice(first + 1, second).join("\n").trim();
}

/** Fills the brief for one run, with the wrapper variant of the transport line, so nothing in it names the arm. */
export function fillBrief(task: Task, wrapper: string): string {
  const person = personById(task.person);
  const values: Record<(typeof PLACEHOLDERS)[number], string> = {
    PERSON_NAME: person.name,
    PERSON_ROLE: person.role,
    PERSON_ID: person.id,
    RUN_ID: "",
    TOOL_LIST: JSON.stringify(toolListing(), null, 2),
    REQUEST: task.prompt,
    TRANSPORT_LINE: `${wrapper} <tool name> '<arguments as JSON>'`,
  };
  const template = briefTemplate();
  const unknown = [...template.matchAll(/\{([A-Z_]+)\}/g)].map((x) => x[1]!).filter((k) => !(PLACEHOLDERS as readonly string[]).includes(k));
  if (unknown.length) throw new Error(`The brief has unknown placeholders: ${unknown.join(", ")}`);
  // One pass, so text inside the request or the tool list is never read as a placeholder.
  return template.replace(/\{(PERSON_NAME|PERSON_ROLE|PERSON_ID|RUN_ID|TOOL_LIST|REQUEST|TRANSPORT_LINE)\}/g, (_m, k: string) => values[k as keyof typeof values]);
}

/** Counts the calls the model has made on a run, from its transcript. */
export function modelCalls(run: string): number {
  return readJsonl<TranscriptLine>(runDir(run), "transcript.jsonl").filter((t) => t.by === "model").length;
}

/** What the wrapper prints and its exit code. */
export interface WrapperOutput {
  out: string;
  code: number;
}

const HARNESS_FAULT = "status: error\nThe tool command failed. This is a fault in the harness, not a reply from the tool.\n";

/** Runs one wrapper invocation: brief, answer, or one tool call; nothing it prints names the arm, task id or run. */
export async function runWrapper(batch: string, id: string, args: string[], stdin: () => string): Promise<WrapperOutput> {
  const m = readManifest(batch);
  const entry = m?.runs.find((r) => r.id === id);
  if (!m || !entry) return { out: "status: error\nThis wrapper does not belong to any run.\n", code: 1 };
  const log = (kind: string, detail: string): void => appendJsonl(runDir(batch), "wrapper-events.jsonl", { at: new Date().toISOString(), id, kind, detail });
  const [sub, ...rest] = args;
  try {
    if (sub === undefined) return { out: "usage: t brief\n       t <tool name> '<arguments as JSON>'\n", code: 2 };
    if (sub === "brief") {
      if (m.tasksSha256 && fileSha(m.tasksFile) !== m.tasksSha256) throw new Error("The task file changed since the batch was planned");
      const task = loadTasks(m.tasksFile).find((t) => t.id === entry.task);
      if (!task) throw new Error(`Task ${entry.task} is not in ${m.tasksFile}`);
      return { out: `${fillBrief(task, entry.wrapper)}\n`, code: 0 };
    }
    if (sub === "answer") {
      const fileFlag = rest[0] === "--file" ? rest[1] : undefined;
      const text = fileFlag ? readFileSync(fileFlag, "utf8") : stdin();
      if (!text.trim()) return { out: "No answer text was given; nothing was stored.\n", code: 1 };
      if (existsSync(join(runDir(entry.run), "answer.txt"))) return { out: "This run already has an answer; answers are never replaced.\n", code: 1 };
      recordAnswer(entry.run, text);
      log("answer", "stored");
      return { out: "Answer stored.\n", code: 0 };
    }
    if (existsSync(join(runDir(entry.run), "answer.txt"))) {
      log("refused", "call after the answer was stored");
      return { out: "status: error\nThis task is finished; no more tool calls are taken.\n", code: 1 };
    }
    if (modelCalls(entry.run) >= m.callLimit) {
      log("limit", `call ${m.callLimit + 1} refused (${sub})`);
      return { out: `status: error\nThe limit of ${m.callLimit} tool calls for this task is reached. No call was made.\n`, code: 1 };
    }
    let parsed: unknown = {};
    const json = rest[0];
    if (json !== undefined && json.trim() !== "") {
      try { parsed = JSON.parse(json); } catch { return { out: "status: error\nThe arguments are not valid JSON.\n", code: 1 }; }
    }
    const info = readRunInfo(runDir(entry.run));
    const r = await callTool(entry.run, { arm: info.arm, person: info.person }, sub, parsed);
    return { out: `status: ${r.isError ? "error" : "ok"}\n${r.blocks.join("\n")}\n`, code: 0 };
  } catch (e) {
    log("harness_fault", e instanceof Error ? e.message : String(e));
    return { out: HARNESS_FAULT, code: 1 };
  }
}

/** The wrapper's entry point: wrapper.ts <batch> <opaque id> <brief | answer [--file f] | tool name> ['<json>']. */
async function main(): Promise<void> {
  const [batch, id, ...args] = process.argv.slice(2);
  if (!batch || !id) {
    process.stderr.write("usage: wrapper.ts <batch> <opaque id> brief | answer [--file <path>] | <tool name> '<json>'\n");
    process.exitCode = 2;
    return;
  }
  const r = await runWrapper(batch, id, args, () => readFileSync(0, "utf8"));
  process.stdout.write(r.out);
  process.exitCode = r.code;
}

if (isMain(import.meta.url)) {
  main().catch(() => {
    process.stdout.write(HARNESS_FAULT);
    process.exitCode = 1;
  });
}
