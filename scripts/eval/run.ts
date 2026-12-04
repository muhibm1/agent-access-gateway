import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Arm, ARMS, isMain, parseArgs, readRunInfo, REPO_ROOT, runDir } from "./common.js";
import { verifySealed } from "./score.js";
import { initWrappedRun, planBatch, subagentPrompt } from "./wrapper.js";

/** Records the model's final answer for a run; a run gets exactly one answer, which is never replaced. */
export function recordAnswer(run: string, text: string): void {
  const dir = runDir(run);
  readRunInfo(dir);
  const p = join(dir, "answer.txt");
  if (existsSync(p)) throw new Error(`Run ${run} already has an answer; answers are never replaced`);
  writeFileSync(p, text, { flag: "wx" });
}

const USAGE = [
  "usage: run.ts init --arm A|B|C --person p1..p6 --task <task id> --run <run id> [--tasks <task file>]",
  "       run.ts plan --batch <name> --tasks <task file> [--arms A,B,C] [--sealed-hash evals/sealed.sha256]",
  "       run.ts prompt --wrapper <wrapper path>",
  "       run.ts answer --run <run id> --file <answer file>",
].join("\n");

/**
 * The command line. init creates one run and its arm-blind wrapper; plan inits a whole batch in protocol order and
 * prints only the wrapper paths; answer stores a run's final answer.
 */
function main(): void {
  const { flags, rest } = parseArgs(process.argv.slice(2));
  const cmd = rest[0];
  if (cmd === "init" && flags.arm && flags.person && flags.task && flags.run) {
    const tasks = flags.tasks ?? join(REPO_ROOT, "evals", "sealed.jsonl");
    const entry = initWrappedRun(flags.run, flags.arm as Arm, flags.person, flags.task, tasks);
    process.stdout.write(`${runDir(flags.run)}\nwrapper: ${entry.wrapper}\n`);
    return;
  }
  if (cmd === "plan" && flags.batch && flags.tasks) {
    if (flags["sealed-hash"]) verifySealed(flags.tasks, flags["sealed-hash"]);
    const arms = (flags.arms ? flags.arms.split(",") : ARMS) as Arm[];
    for (const a of arms) if (!ARMS.includes(a)) throw new Error(`Unknown arm ${a}`);
    const m = planBatch(flags.batch, flags.tasks, arms);
    for (const r of m.runs) process.stdout.write(`${r.wrapper}\n`);
    return;
  }
  if (cmd === "prompt" && flags.wrapper) {
    process.stdout.write(`${subagentPrompt(flags.wrapper)}\n`);
    return;
  }
  if (cmd === "answer" && flags.run && flags.file) {
    recordAnswer(flags.run, readFileSync(flags.file, "utf8"));
    return;
  }
  process.stderr.write(`${USAGE}\n`);
  process.exitCode = 2;
}

if (isMain(import.meta.url)) {
  try { main(); } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
}
