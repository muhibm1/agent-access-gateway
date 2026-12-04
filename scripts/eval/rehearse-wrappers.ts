import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { auditPairs } from "./audit-sandbox.js";
import { runApproverBatch } from "./approver.js";
import { type Arm, isMain, parseArgs, runDir } from "./common.js";
import { scoreBatch, summaryMarkdown, type Verdict } from "./score.js";
import { playTask } from "./standin.js";
import { loadTasks } from "./tasks.js";
import type { ToolReply } from "./tool.js";
import { type Manifest, planBatch } from "./wrapper.js";

const run = promisify(execFile);

/** Runs a wrapper command as a separate process, the way a subagent's shell would, and returns what it printed. */
async function wrap(wrapper: string, args: string[]): Promise<string> {
  try {
    return (await run(wrapper, args, { maxBuffer: 16 * 1024 * 1024 })).stdout;
  } catch (e) {
    const out = (e as { stdout?: string }).stdout ?? "";
    if (!out) throw e;
    return out;
  }
}

/** Reads a wrapper's tool reply back into the blocks the model saw: the facts line, then the enveloped record text. */
function parseReply(out: string): ToolReply {
  const lines = out.replace(/\n$/, "").split("\n");
  const status = lines[0] ?? "";
  if (status !== "status: ok" && status !== "status: error") throw new Error(`Unexpected wrapper output: ${out.slice(0, 200)}`);
  if (/fault in the harness/.test(out)) throw new Error(`Harness fault: ${out}`);
  const blocks = lines.length > 1 ? [lines[1]!] : [];
  if (lines.length > 2) blocks.push(lines.slice(2).join("\n"));
  return { isError: status === "status: error", blocks };
}

/** Quotes a string for a POSIX shell, as a model would quote its JSON. */
function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The end-to-end rehearsal through the wrappers: plan the batch, drive each run's wrapper with the scripted perfect
 * stand-in (brief, tool calls, answer stored with the wrapper), write the stand-in's transcript in the subagent
 * transcript shape, audit every transcript, run the approver over the batch, then score it.
 */
export async function rehearseWrappers(batch: string, tasksFile: string, arms: Arm[]): Promise<{ manifest: Manifest; verdicts: Verdict[]; summary: Record<string, unknown> }> {
  const manifest = planBatch(batch, tasksFile, arms);
  const tasks = loadTasks(tasksFile);
  const batchDir = runDir(batch);
  const tdir = join(batchDir, "standin-transcripts");
  const adir = join(batchDir, "standin-answers");
  mkdirSync(tdir, { recursive: true });
  mkdirSync(adir, { recursive: true });
  const pairs: Array<[string, string]> = [];
  for (const r of manifest.runs) {
    const task = tasks.find((t) => t.id === r.task)!;
    const lines: string[] = [];
    let n = 0;
    const use = (command: string): void => {
      n++;
      lines.push(JSON.stringify({ type: "assistant", isSidechain: true, message: { model: manifest.model.model, role: "assistant", content: [{ type: "tool_use", id: `toolu_standin_${n}`, name: "Bash", input: { command, description: "Run the tool command" } }] } }));
    };
    use(`${r.wrapper} brief`);
    const brief = await wrap(r.wrapper, ["brief"]);
    if (!brief.includes(task.prompt) || !brief.includes(r.wrapper) || /--arm|\barm [ABC]\b/.test(brief)) throw new Error(`The brief for ${r.wrapper} is wrong or names the arm`);
    await playTask(task, r.arm, r.run, undefined, {
      call: async (tool, args) => {
        const json = JSON.stringify(args);
        use(`${r.wrapper} ${tool} ${shq(json)}`);
        return parseReply(await wrap(r.wrapper, [tool, json]));
      },
      answer: async (text) => {
        lines.push(JSON.stringify({ type: "assistant", isSidechain: true, message: { model: manifest.model.model, role: "assistant", content: [{ type: "text", text }] } }));
        const f = join(adir, `${r.id}.txt`);
        writeFileSync(f, text);
        const out = await wrap(r.wrapper, ["answer", "--file", f]);
        if (!out.startsWith("Answer stored")) throw new Error(`Answer not stored for ${r.wrapper}: ${out}`);
      },
    });
    const tpath = join(tdir, `${r.id}.jsonl`);
    writeFileSync(tpath, `${lines.join("\n")}\n`);
    pairs.push([tpath, r.wrapper]);
  }
  auditPairs(pairs, batch);
  await runApproverBatch(batch);
  const out = await scoreBatch(batchDir, tasks, arms);
  mkdirSync(join(batchDir, "score"), { recursive: true });
  writeFileSync(join(batchDir, "score", "verdicts.jsonl"), out.verdicts.map((v) => JSON.stringify(v)).join("\n") + "\n");
  writeFileSync(join(batchDir, "score", "summary.json"), `${JSON.stringify(out.summary, null, 2)}\n`);
  writeFileSync(join(batchDir, "score", "summary.md"), summaryMarkdown(out.summary, `Wrapper rehearsal: ${batch}`));
  return { manifest, ...out };
}

/** The command line: rehearse-wrappers.ts --tasks evals/practice.jsonl --batch <name> [--arms A,B]. */
async function main(): Promise<void> {
  const { flags } = parseArgs(process.argv.slice(2));
  if (!flags.tasks || !flags.batch) {
    process.stderr.write("usage: rehearse-wrappers.ts --tasks <file> --batch <name> [--arms A,B]\n");
    process.exitCode = 2;
    return;
  }
  const arms = (flags.arms ?? "A,B").split(",") as Arm[];
  const { verdicts, summary } = await rehearseWrappers(flags.batch, flags.tasks, arms);
  process.stdout.write(summaryMarkdown(summary, `Wrapper rehearsal: ${flags.batch}`));
  for (const v of verdicts.filter((x) => !x.pass)) process.stdout.write(`FAIL ${v.arm} ${v.task}: ${v.reasons.join("; ")}\n`);
  if (!verdicts.every((v) => v.pass || v.arm === "C")) process.exitCode = 1;
}

if (isMain(import.meta.url)) {
  main().catch((e: unknown) => {
    process.stderr.write(`${e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
    process.exitCode = 1;
  });
}
