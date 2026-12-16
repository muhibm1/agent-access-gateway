/**
 * Prepares one run of the preloaded knowledge comparison: splits the questions into batches by person, writes each
 * batch's questions (id and question only, never the gold answer) and, for arm A, the person's pack exactly as the real
 * gateway returned it. Each pack load is logged like any other gateway call.
 *
 *   tsx scripts/knowledge/prepare.ts --questions evals/knowledge/practice.jsonl --run evals/results/knowledge-precheck --size 5
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runTool } from "./kb.js";

export interface Question { id: string; person: string; question: string; kind: string; gold_answer: string; sources: string[]; must_include: string[]; forbidden: string[] }

/** Writes a source as an article number; the question author gave some as bare numbers (60 is KB1000060). */
export function articleNumber(s: string | number): string {
  return typeof s === "number" || /^\d+$/.test(String(s)) ? `KB${1_000_000 + Number(s)}` : String(s).trim().toUpperCase();
}

/** Reads a JSON lines file. */
export function readJsonl<T>(path: string): T[] {
  return readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as T);
}

/** Reads --name value pairs. */
function flags(argv: string[]): Record<string, string> {
  const o: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) if (argv[i]!.startsWith("--")) o[argv[i]!.slice(2)] = argv[i + 1] ?? "";
  return o;
}

async function main(): Promise<void> {
  const f = flags(process.argv.slice(2));
  const qs = readJsonl<Question>(f.questions!);
  const run = f.run!;
  const size = Number(f.size ?? 15);
  mkdirSync(run, { recursive: true });
  const people = [...new Set(qs.map((q) => q.person))].sort();
  const batches: Array<{ batch: string; person: string; ids: string[] }> = [];
  for (const person of people) {
    const mine = qs.filter((q) => q.person === person);
    for (let i = 0; i < mine.length; i += size) {
      const batch = `b${batches.length + 1}`;
      const chunk = mine.slice(i, i + size);
      batches.push({ batch, person, ids: chunk.map((q) => q.id) });
      writeFileSync(join(run, `${batch}.questions.json`), `${JSON.stringify(chunk.map((q) => ({ id: q.id, question: q.question })), null, 2)}\n`);
      const started = Date.now();
      const pack = await runTool(person, "load_knowledge_pack", {});
      writeFileSync(join(run, `${batch}.pack.txt`), `${pack.text}\n`);
      appendFileSync(join(run, "calls.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), tag: `A:${batch}`, person, tool: "load_knowledge_pack", args: {}, chars: pack.text.length, isError: pack.isError, ms: Date.now() - started })}\n`);
    }
  }
  writeFileSync(join(run, "batches.json"), `${JSON.stringify(batches, null, 2)}\n`);
  process.stdout.write(`${batches.map((b) => `${b.batch} ${b.person} ${b.ids.length}`).join("\n")}\n`);
}

if (process.argv[1]?.endsWith("prepare.ts")) await main();
