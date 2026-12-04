import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { auditPairs, HANDBACK } from "./audit-sandbox.js";
import { storeAnswers } from "./store-answers.js";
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
 * stand-in (brief, tool calls, a SubagentHandback answer), write its transcript in the subagent
 * transcript shape, store the answers with store-answers, audit every transcript, run the approver, then score.
 */
export async function rehearseWrappers(batch: string, tasksFile: string, arms: Arm[]): Promise<{ manifest: Manifest; verdicts: Verdict[]; summary: Record<string, unknown> }> {
  const manifest = planBatch(batch, tasksFile, arms);
  const tasks = loadTasks(tasksFile);
  const batchDir = runDir(batch);
  const tdir = join(batchDir, "standin-transcripts");
  mkdirSync(tdir, { recursive: true });

  const map: Array<[string, string]> = [];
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
      answer: (text) => {
        // An intermediate text first, then the handback: store-answers must take the handback, not the last text.
        lines.push(JSON.stringify({ type: "assistant", isSidechain: true, message: { model: manifest.model.model, role: "assistant", content: [{ type: "text", text: "Checked my work; handing back the answer." }] } }));
        n++;
        lines.push(JSON.stringify({ type: "assistant", isSidechain: true, message: { model: manifest.model.model, role: "assistant", content: [{ type: "tool_use", id: `toolu_standin_${n}`, name: HANDBACK, input: { message: text } }] } }));
      },
    });
    const agent = `standin${r.order}`;
    writeFileSync(join(tdir, `agent-${agent}.jsonl`), `${lines.join("\n")}\n`);
    map.push([agent, r.wrapper]);
  }
  const pairsFile = join(batchDir, "pairs.txt");
  const stored = await storeAnswers(batch, map, tdir, pairsFile);
  const notStored = stored.filter((s) => s.outcome !== "Answer stored." || s.source !== "handback");
  if (notStored.length) throw new Error(`Answers not stored from the handback: ${JSON.stringify(notStored.slice(0, 3))}`);
  const pairs = readFileSync(pairsFile, "utf8").split("\n").filter(Boolean).map((l) => l.split(" ") as [string, string]);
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
