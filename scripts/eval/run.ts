import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Arm, initRun, isMain, parseArgs, readRunInfo, runDir } from "./common.js";

/** Records the model's final answer for a run; a run gets exactly one answer, which is never replaced. */
export function recordAnswer(run: string, text: string): void {
  const dir = runDir(run);
  readRunInfo(dir);
  const p = join(dir, "answer.txt");
  if (existsSync(p)) throw new Error(`Run ${run} already has an answer; answers are never replaced`);
  writeFileSync(p, text, { flag: "wx" });
}

/** The command line: run.ts init --arm A --person p3 --task P021 --run <id>, or run.ts answer --run <id> --file <path>. */
function main(): void {
  const { flags, rest } = parseArgs(process.argv.slice(2));
  const cmd = rest[0];
  if (cmd === "init" && flags.arm && flags.person && flags.task && flags.run) {
    const dir = initRun(flags.run, flags.arm as Arm, flags.person, flags.task);
    process.stdout.write(`${dir}\n`);
    return;
  }
  if (cmd === "answer" && flags.run && flags.file) {
    recordAnswer(flags.run, readFileSync(flags.file, "utf8"));
    return;
  }
  process.stderr.write("usage: run.ts init --arm A|B|C --person p1..p6 --task <task id> --run <run id>\n       run.ts answer --run <run id> --file <answer file>\n");
  process.exitCode = 2;
}

if (isMain(import.meta.url)) {
  try { main(); } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
}
