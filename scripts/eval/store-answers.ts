import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { type ExtractedAnswer, extractAnswer } from "./audit-sandbox.js";
import { isMain, parseArgs, runDir } from "./common.js";
import { readManifest } from "./wrapper.js";

const run = promisify(execFile);

/** What happened to one subagent's answer. */
export interface StoredAnswer {
  agent: string;
  wrapper: string;
  transcript: string;
  source: ExtractedAnswer["source"] | "missing-transcript";
  outcome: string;
}

/** Reads a map file with one "<agent id> <wrapper path>" per line; an "agent-" prefix on the id is accepted. */
export function readAgentMap(path: string): Array<[string, string]> {
  return readFileSync(path, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => {
    const [a, w, ...more] = l.split(/\s+/);
    const agent = (a ?? "").replace(/^agent-/, "");
    if (!/^[A-Za-z0-9]+$/.test(agent) || !w || more.length) throw new Error(`Bad line in ${path}: ${l}`);
    return [agent, w];
  });
}

/**
 * Finds each subagent's transcript, takes its answer (the SubagentHandback message, or else the last assistant text),
 * stores it through the run's wrapper, and writes the pairs file the sandbox audit reads.
 */
export async function storeAnswers(batch: string, map: Array<[string, string]>, subagentsDir: string, pairsOut: string): Promise<StoredAnswer[]> {
  const m = readManifest(batch);
  if (!m) throw new Error(`Batch ${batch} has no manifest`);
  const known = new Set(m.runs.map((r) => r.wrapper));
  for (const [, w] of map) if (!known.has(w)) throw new Error(`Wrapper ${w} is not part of batch ${batch}`);
  const answersDir = join(runDir(batch), "answers");
  mkdirSync(answersDir, { recursive: true });
  const out: StoredAnswer[] = [];
  const pairs: string[] = [];
  for (const [agent, wrapper] of map) {
    const transcript = join(resolve(subagentsDir), `agent-${agent}.jsonl`);
    if (!existsSync(transcript)) { out.push({ agent, wrapper, transcript, source: "missing-transcript", outcome: "not stored: no transcript" }); continue; }
    pairs.push(`${transcript} ${wrapper}`);
    const ans = extractAnswer(readFileSync(transcript, "utf8"));
    if (ans.source === "none") { out.push({ agent, wrapper, transcript, source: "none", outcome: "not stored: no answer in the transcript" }); continue; }
    const file = join(answersDir, `agent-${agent}.txt`);
    writeFileSync(file, ans.text);
    let printed: string;
    try { printed = (await run(wrapper, ["answer", "--file", file])).stdout; } catch (e) { printed = (e as { stdout?: string }).stdout ?? String(e); }
    out.push({ agent, wrapper, transcript, source: ans.source, outcome: printed.trim() });
  }
  writeFileSync(pairsOut, `${pairs.join("\n")}\n`);
  return out;
}

/** The command line: store-answers.ts --batch <name> --map <file> --subagents <folder> [--pairs-out <file>]. */
async function main(): Promise<void> {
  const { flags } = parseArgs(process.argv.slice(2));
  if (!flags.batch || !flags.map || !flags.subagents) {
    process.stderr.write("usage: store-answers.ts --batch <name> --map <agent map file> --subagents <subagents folder> [--pairs-out <file>]\n");
    process.exitCode = 2;
    return;
  }
  const pairsOut = flags["pairs-out"] ?? join(runDir(flags.batch), "pairs.txt");
  const results = await storeAnswers(flags.batch, readAgentMap(flags.map), flags.subagents, pairsOut);
  let bad = 0;
  for (const r of results) {
    const ok = r.outcome === "Answer stored.";
    if (!ok) bad++;
    process.stdout.write(`${ok ? "OK" : "PROBLEM"} agent-${r.agent} ${r.wrapper} (${r.source}): ${r.outcome}\n`);
  }
  process.stdout.write(`Stored ${results.length - bad} of ${results.length} answers. Pairs for the audit: ${pairsOut}\n`);
  if (bad) process.exitCode = 1;
}

if (isMain(import.meta.url)) {
  main().catch((e: unknown) => {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 2;
  });
}
