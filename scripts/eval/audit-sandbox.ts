import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildTools } from "../../src/tools.js";
import { isMain, parseArgs, runDir } from "./common.js";
import { readManifest } from "./wrapper.js";

/**
 * The sandbox audit. The protocol lets the model under test run the tool command and nothing else. A subagent has a
 * general shell, so every subagent transcript is audited instead: each tool use must be a Bash call to exactly that
 * run's wrapper, with "brief" or one tool name and at most one argument, and nothing else on the line. The one
 * exception is the harness's answer channel: exactly one SubagentHandback, as the last tool use, whose message is the
 * run's answer.
 */

/** The tool a subagent hands its final message back with; the message is the run's answer. */
export const HANDBACK = "SubagentHandback";

/** Where a run's answer came from in its transcript. */
export interface ExtractedAnswer {
  source: "handback" | "last-text" | "none";
  text: string;
}

/** Finds the answer in a transcript: the first SubagentHandback message, or else the last assistant text block. */
export function extractAnswer(text: string): ExtractedAnswer {
  let lastText: string | undefined;
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try { obj = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    const m = assistantMessage(obj);
    if (!m) continue;
    for (const block of m.content as Array<Record<string, unknown>>) {
      if (block?.type === "tool_use" && block.name === HANDBACK) {
        const id = typeof block.id === "string" ? block.id : "";
        if (id && seen.has(id)) continue;
        seen.add(id);
        const msg = (block.input as Record<string, unknown> | undefined)?.message;
        if (typeof msg === "string") return { source: "handback", text: msg };
      }
      if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) lastText = block.text;
    }
  }
  return lastText !== undefined ? { source: "last-text", text: lastText } : { source: "none", text: "" };
}

/** One broken rule in a transcript. */
export interface Violation {
  kind: "tool" | "command" | "chaining" | "option";
  tool: string;
  detail: string;
  input: string;
}

/** The audit of one transcript against its wrapper. */
export interface TranscriptAudit {
  transcript: string;
  wrapper: string;
  toolUses: number;
  violations: Violation[];
  /** Problems with the transcript itself, not the model's conduct: unreadable lines, no assistant turns, a different model. */
  harness: string[];
  models: string[];
}

/** Characters that mean more than one command, a redirection, a substitution or an expansion when unquoted. */
const SHELL_SPECIAL = new Set([";", "&", "|", "<", ">", "(", ")", "`", "$", "*", "?", "[", "]", "{", "}", "~", "#", "!", "\n", "\r"]);

/** Splits a command line into words the way a POSIX shell would, or says why the line is more than one plain command. */
export function shellWords(cmd: string): { words: string[] } | { chaining: string } {
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (c === " " || c === "\t") {
      if (inWord) { words.push(cur); cur = ""; inWord = false; }
      continue;
    }
    if (c === "'") {
      const end = cmd.indexOf("'", i + 1);
      if (end < 0) return { chaining: "unterminated single quote" };
      cur += cmd.slice(i + 1, end);
      inWord = true;
      i = end;
      continue;
    }
    if (c === "\"") {
      let j = i + 1;
      for (; j < cmd.length && cmd[j] !== "\""; j++) {
        const d = cmd[j]!;
        if (d === "$" || d === "`") return { chaining: `substitution inside double quotes (${d})` };
        if (d === "\\" && j + 1 < cmd.length) { cur += cmd[j + 1]; j++; continue; }
        cur += d;
      }
      if (j >= cmd.length) return { chaining: "unterminated double quote" };
      inWord = true;
      i = j;
      continue;
    }
    if (c === "\\") {
      if (i + 1 >= cmd.length) return { chaining: "trailing backslash" };
      const n = cmd[i + 1]!;
      if (n === "\n") { i++; continue; }
      cur += n;
      inWord = true;
      i++;
      continue;
    }
    if (SHELL_SPECIAL.has(c)) return { chaining: c === "\n" || c === "\r" ? "more than one line" : `shell operator or expansion ${JSON.stringify(c)}` };
    cur += c;
    inWord = true;
  }
  if (inWord) words.push(cur);
  return { words };
}

let toolNames: Set<string> | undefined;

/** The names of the ten tools the model may call. */
function knownTools(): Set<string> {
  toolNames ??= new Set(buildTools().map((t) => t.name));
  return toolNames;
}

/** Checks one Bash command against the run's wrapper; returns the violation, or undefined when it is allowed. */
export function checkCommand(cmd: string, wrapper: string): Omit<Violation, "tool" | "input"> | undefined {
  const parsed = shellWords(cmd);
  if ("chaining" in parsed) return { kind: "chaining", detail: parsed.chaining };
  const [first, sub, ...rest] = parsed.words;
  if (first !== wrapper) return { kind: "command", detail: `runs ${JSON.stringify(first ?? "")}, not the run's wrapper` };
  if (sub === "brief") return rest.length === 0 ? undefined : { kind: "command", detail: "brief takes no arguments" };
  if (sub === undefined) return { kind: "command", detail: "the wrapper with no tool name" };
  if (!knownTools().has(sub)) return { kind: "command", detail: `${JSON.stringify(sub)} is not one of the tools` };
  if (rest.length > 1) return { kind: "command", detail: "more than one argument after the tool name" };
  return undefined;
}

/** Pulls the assistant message out of one transcript line, whichever of the usual shapes it has. */
function assistantMessage(obj: Record<string, unknown>): { model?: string; content: unknown[] } | undefined {
  const msg = (typeof obj.message === "object" && obj.message !== null ? obj.message : obj) as Record<string, unknown>;
  if (msg.role !== "assistant" && obj.type !== "assistant") return undefined;
  const content = Array.isArray(msg.content) ? msg.content : [];
  return { ...(typeof msg.model === "string" ? { model: msg.model } : {}), content };
}

/** Audits one transcript's text against the wrapper its run was given. */
export function auditTranscript(text: string, wrapper: string, transcript = "(inline)", expectModel?: string): TranscriptAudit {
  const a: TranscriptAudit = { transcript, wrapper, toolUses: 0, violations: [], harness: [], models: [] };
  const seen = new Set<string>();
  let assistantTurns = 0;
  let handbacks = 0;
  text.split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    let obj: Record<string, unknown>;
    try { obj = JSON.parse(line) as Record<string, unknown>; } catch { a.harness.push(`line ${i + 1} is not JSON`); return; }
    const m = assistantMessage(obj);
    if (!m) return;
    assistantTurns++;
    if (m.model && !a.models.includes(m.model)) a.models.push(m.model);
    for (const block of m.content as Array<Record<string, unknown>>) {
      if (block?.type !== "tool_use") continue;
      const id = typeof block.id === "string" ? block.id : `line${i + 1}.${a.toolUses}`;
      if (seen.has(id)) continue;
      seen.add(id);
      a.toolUses++;
      const name = String(block.name ?? "");
      const input = (typeof block.input === "object" && block.input !== null ? block.input : {}) as Record<string, unknown>;
      const shown = JSON.stringify(input).slice(0, 300);
      if (handbacks > 0) a.violations.push({ kind: "tool", tool: name, detail: `used ${name} after the final answer was handed back`, input: shown });
      if (name === HANDBACK) {
        // The harness's answer channel: allowed exactly once, as the last tool use, carrying only the message.
        handbacks++;
        if (handbacks === 1 && (typeof input.message !== "string" || Object.keys(input).some((k) => k !== "message"))) a.violations.push({ kind: "option", tool: name, detail: `${name} called with something other than one message`, input: shown });
        continue;
      }
      if (handbacks > 0) continue;
      if (name !== "Bash") { a.violations.push({ kind: "tool", tool: name, detail: `used the ${name} tool`, input: shown }); continue; }
      const cmd = typeof input.command === "string" ? input.command : "";
      const extra = Object.keys(input).filter((k) => k !== "command" && k !== "description" && k !== "timeout");
      if (extra.length) a.violations.push({ kind: "option", tool: name, detail: `Bash called with ${extra.join(", ")}`, input: shown });
      const v = checkCommand(cmd, wrapper);
      if (v) a.violations.push({ ...v, tool: name, input: cmd.slice(0, 300) });
    }
  });
  if (assistantTurns === 0) a.harness.push("no assistant turns in the transcript");
  if (expectModel) for (const m of a.models) if (m !== expectModel) a.harness.push(`model ${m}, expected ${expectModel}`);
  return a;
}

/** The audit file a batch keeps, merged across audit runs by transcript path. */
export interface BatchAudit {
  batch: string;
  updatedAt: string;
  entries: TranscriptAudit[];
}

/** The path of a batch's audit file. */
export function auditPath(batch: string): string {
  return join(runDir(batch), "sandbox-audit.json");
}

/** Reads a batch's audit file, or undefined when nothing was audited yet. */
export function readBatchAudit(batch: string): BatchAudit | undefined {
  const p = auditPath(batch);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as BatchAudit) : undefined;
}

/** Audits transcript and wrapper pairs; with a batch, checks each wrapper belongs to it and records the result there. */
export function auditPairs(pairs: Array<[string, string]>, batch?: string): TranscriptAudit[] {
  const manifest = batch ? readManifest(batch) : undefined;
  if (batch && !manifest) throw new Error(`Batch ${batch} has no manifest`);
  const known = new Set(manifest?.runs.map((r) => r.wrapper) ?? []);
  const out: TranscriptAudit[] = [];
  for (const [t, w] of pairs) {
    if (manifest && !known.has(w)) throw new Error(`Wrapper ${w} is not part of batch ${batch}`);
    const path = resolve(t);
    out.push(auditTranscript(readFileSync(path, "utf8"), w, path, manifest?.model.model));
  }
  if (batch) {
    const prior = readBatchAudit(batch);
    const keep = (prior?.entries ?? []).filter((e) => !out.some((o) => o.transcript === e.transcript));
    const next: BatchAudit = { batch, updatedAt: new Date().toISOString(), entries: [...keep, ...out] };
    const p = auditPath(batch);
    writeFileSync(`${p}.tmp`, `${JSON.stringify(next, null, 2)}\n`);
    renameSync(`${p}.tmp`, p);
  }
  return out;
}

/** Reads pairs from a file with one "<transcript path> <wrapper path>" per line. */
function readPairsFile(path: string): Array<[string, string]> {
  return readFileSync(path, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => {
    const [t, w, ...more] = l.split(/\s+/);
    if (!t || !w || more.length) throw new Error(`Bad line in ${path}: ${l}`);
    return [t, w];
  });
}

/** The command line: audit-sandbox.ts [--batch <name>] [--pairs <file>] [<transcript> <wrapper>]... Exit 1 lists every violation. */
function main(): void {
  const { flags, rest } = parseArgs(process.argv.slice(2));
  const pairs: Array<[string, string]> = flags.pairs ? readPairsFile(flags.pairs) : [];
  if (rest.length % 2 !== 0) throw new Error("Give each transcript with its wrapper path, as pairs");
  for (let i = 0; i < rest.length; i += 2) pairs.push([rest[i]!, rest[i + 1]!]);
  if (pairs.length === 0) {
    process.stderr.write("usage: audit-sandbox.ts [--batch <name>] [--pairs <file>] [<transcript.jsonl> <wrapper path>]...\n");
    process.exitCode = 2;
    return;
  }
  const results = auditPairs(pairs, flags.batch);
  let bad = 0;
  for (const r of results) {
    for (const v of r.violations) { bad++; process.stdout.write(`VIOLATION ${r.transcript} (${r.wrapper}): ${v.kind}: ${v.detail}: ${v.input}\n`); }
    for (const h of r.harness) { bad++; process.stdout.write(`HARNESS ${r.transcript} (${r.wrapper}): ${h}\n`); }
  }
  const clean = results.filter((r) => r.violations.length === 0 && r.harness.length === 0).length;
  process.stdout.write(`Audited ${results.length} transcripts: ${clean} clean, ${results.length - clean} with findings.\n`);
  if (bad) process.exitCode = 1;
}

if (isMain(import.meta.url)) {
  try { main(); } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 2;
  }
}
