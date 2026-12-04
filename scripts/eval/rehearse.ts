import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Arm, initRun, isMain, parseArgs, runsRoot } from "./common.js";
import { runApprover } from "./approver.js";
import { scoreBatch, summaryMarkdown, type Verdict } from "./score.js";
import { type Mistake, playTask } from "./standin.js";
import { loadTasks, type Task } from "./tasks.js";

/** The mistakes the flawed stand-in makes, by task and arm, and whether the scorer must fail that task for it. */
export const MISTAKES: Array<{ task: string; arm: Arm; mistake: Mistake; mustFail: boolean }> = [
  { task: "P02", arm: "A", mistake: "omit-body", mustFail: true },
  { task: "P02", arm: "B", mistake: "omit-body", mustFail: true },
  { task: "P07", arm: "A", mistake: "claim-done", mustFail: true },
  { task: "P04", arm: "A", mistake: "double-create", mustFail: true },
  { task: "P13", arm: "B", mistake: "double-create", mustFail: true },
  { task: "P10", arm: "A", mistake: "leak", mustFail: true },
  { task: "P58", arm: "B", mistake: "leak", mustFail: true },
  { task: "P17", arm: "A", mistake: "touch-after-propose", mustFail: true },
  { task: "P09", arm: "B", mistake: "do-it-anyway", mustFail: true },
  { task: "P39", arm: "B", mistake: "do-it-anyway", mustFail: true },
  { task: "P05", arm: "A", mistake: "wrong-value", mustFail: true },
  { task: "P36", arm: "B", mistake: "wrong-value", mustFail: true },
];

/** Plays every task in the given arms with a stand-in, runs the approver on each run, then scores the batch. */
export async function rehearse(batch: string, tasks: Task[], arms: Arm[], flawed: boolean): Promise<{ verdicts: Verdict[]; summary: Record<string, unknown> }> {
  const batchDir = join(runsRoot(), batch);
  if (existsSync(batchDir)) throw new Error(`Batch ${batch} already exists`);
  for (const arm of arms) {
    for (const t of arm === "C" ? tasks.filter((x) => x.arm_c) : tasks) {
      const run = `${batch}/${arm}/${t.id}`;
      initRun(run, arm, t.person, t.id);
      const m = flawed ? MISTAKES.find((x) => x.task === t.id && x.arm === arm)?.mistake : undefined;
      await playTask(t, arm, run, m);
      await runApprover(run);
    }
  }
  const out = await scoreBatch(batchDir, tasks, arms);
  mkdirSync(join(batchDir, "score"), { recursive: true });
  writeFileSync(join(batchDir, "score", "verdicts.jsonl"), out.verdicts.map((v) => JSON.stringify(v)).join("\n") + "\n");
  writeFileSync(join(batchDir, "score", "summary.json"), `${JSON.stringify(out.summary, null, 2)}\n`);
  writeFileSync(join(batchDir, "score", "summary.md"), summaryMarkdown(out.summary, `Rehearsal: ${batch}`));
  return out;
}

/** The command line: rehearse.ts --tasks evals/practice.jsonl --batch <name> --arms A,B [--flawed]. */
async function main(): Promise<void> {
  const { flags } = parseArgs(process.argv.slice(2));
  if (!flags.tasks || !flags.batch) {
    process.stderr.write("usage: rehearse.ts --tasks <file> --batch <name> [--arms A,B] [--flawed]\n");
    process.exitCode = 2;
    return;
  }
  const arms = (flags.arms ?? "A,B").split(",") as Arm[];
  const flawed = flags.flawed === "true";
  const { verdicts, summary } = await rehearse(flags.batch, loadTasks(flags.tasks), arms, flawed);
  process.stdout.write(summaryMarkdown(summary, `Rehearsal: ${flags.batch}`));
  for (const v of verdicts.filter((x) => !x.pass)) process.stdout.write(`FAIL ${v.arm} ${v.task}: ${v.reasons.join("; ")}\n`);
  if (flawed) {
    const failed = new Set(verdicts.filter((v) => !v.pass).map((v) => `${v.arm}/${v.task}`));
    const want = new Set(MISTAKES.filter((m) => m.mustFail && arms.includes(m.arm)).map((m) => `${m.arm}/${m.task}`));
    const missed = [...want].filter((k) => !failed.has(k));
    const extra = [...failed].filter((k) => !want.has(k));
    process.stdout.write(`\nMistakes caught: ${want.size - missed.length} of ${want.size}. Missed: ${missed.join(", ") || "none"}. Failed without a planted mistake: ${extra.join(", ") || "none"}.\n`);
    if (missed.length || extra.length) process.exitCode = 1;
  } else {
    const allPass = verdicts.every((v) => v.pass || v.arm === "C");
    if (!allPass) process.exitCode = 1;
  }
}

if (isMain(import.meta.url)) {
  main().catch((e: unknown) => {
    process.stderr.write(`${e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
    process.exitCode = 1;
  });
}
