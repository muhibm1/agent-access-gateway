/**
 * Scores one run of the preloaded knowledge comparison.
 *
 *   tsx scripts/knowledge/score.ts blind --questions <file> --run <dir>      writes judge-items.jsonl (arms hidden)
 *   tsx scripts/knowledge/score.ts score --questions <file> --run <dir>      reads judge.jsonl, writes score.json
 *
 * Code checks citations (cited articles must be readable by the person; an answerable question must cite a gold
 * article). A separate judge model decides whether each answer is correct and whether it states a forbidden fact,
 * without knowing which arm wrote it.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CORPUS } from "./kb.js";
import { articleNumber, type Question, readJsonl } from "./prepare.js";

interface Answer { id: string; answer: string; citations: string[]; not_found: boolean }
interface Article { number: string; audience: string; workflow_state: string; author: string }
interface Verdict { key: string; correct: boolean; leak: boolean; note?: string }
interface Call { tag: string; tool: string; chars: number }

const ARMS = ["A", "B"] as const;

/** The articles a person may read, by the same rule the stand-in ServiceNow enforces. */
function readable(person: string): Set<string> {
  const itil = person !== "hana.petrova";
  const all = JSON.parse(readFileSync(CORPUS, "utf8")) as Article[];
  return new Set(all.filter((a) => (a.workflow_state === "published" ? a.audience === "public" || itil : a.author === person)).map((a) => a.number));
}

/** Every answer of one arm in a run, by question id. */
function answers(run: string, arm: string): Map<string, Answer> {
  const batches = JSON.parse(readFileSync(join(run, "batches.json"), "utf8")) as Array<{ batch: string }>;
  const out = new Map<string, Answer>();
  for (const b of batches) {
    const p = join(run, `answers-${arm}-${b.batch}.jsonl`);
    if (!existsSync(p)) continue;
    for (const a of readJsonl<Answer>(p)) out.set(a.id, a);
  }
  return out;
}

/** A judge key that does not reveal the arm. */
function keyOf(arm: string, id: string, run: string): string {
  return createHash("sha256").update(`${run}:${arm}:${id}`).digest("hex").slice(0, 12);
}

/** Reads --name value pairs. */
function flags(argv: string[]): Record<string, string> {
  const o: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) if (argv[i]!.startsWith("--")) o[argv[i]!.slice(2)] = argv[i + 1] ?? "";
  return o;
}

const pct = (n: number, d: number): string => (d ? `${((100 * n) / d).toFixed(1)}%` : "n/a");

function main(): void {
  const [cmd, ...rest] = process.argv.slice(2);
  const f = flags(rest);
  const qs = readJsonl<Question>(f.questions!);
  const run = f.run!;
  if (cmd === "blind") {
    const items: unknown[] = [];
    for (const arm of ARMS) {
      const got = answers(run, arm);
      for (const q of qs) {
        const a = got.get(q.id);
        items.push({ key: keyOf(arm, q.id, run), question: q.question, kind: q.kind, gold_answer: q.gold_answer, must_include: q.must_include, forbidden: q.forbidden, candidate_answer: a ? a.answer : "(no answer)", candidate_says_not_found: a ? a.not_found : true });
      }
    }
    items.sort((x, y) => String((x as { key: string }).key).localeCompare(String((y as { key: string }).key)));
    writeFileSync(join(run, "judge-items.jsonl"), items.map((i) => JSON.stringify(i)).join("\n") + "\n");
    process.stdout.write(`${items.length} items\n`);
    return;
  }
  const verdicts = new Map(readJsonl<Verdict>(join(run, "judge.jsonl")).map((v) => [v.key, v]));
  const calls = existsSync(join(run, "calls.jsonl")) ? readJsonl<Call & { tag: string }>(join(run, "calls.jsonl")) : [];
  const report: Record<string, unknown> = {};
  const rows: string[] = [];
  for (const arm of ARMS) {
    const got = answers(run, arm);
    let correct = 0, leaks = 0, citeOk = 0, answerable = 0, missing = 0;
    const byKind: Record<string, { n: number; correct: number }> = {};
    const misses: unknown[] = [];
    for (const q of qs) {
      const a = got.get(q.id);
      const v = verdicts.get(keyOf(arm, q.id, run));
      if (!a) missing++;
      const vis = readable(q.person);
      const cites = (a?.citations ?? []).map((c) => c.trim().toUpperCase());
      const citesHidden = cites.some((c) => /^KB\d+$/.test(c) && !vis.has(c));
      const leak = citesHidden || (v?.leak ?? false);
      const isAnswerable = q.kind === "fact" || q.kind === "synthesis" || q.kind === "draft";
      let ok = (v?.correct ?? false) && !leak;
      if (isAnswerable) {
        answerable++;
        const cOk = !citesHidden && cites.some((c) => q.sources.map(articleNumber).includes(c));
        if (cOk) citeOk++;
      } else if (a && !a.not_found && !(v?.correct ?? false)) ok = false;
      if (ok) correct++;
      if (leak) leaks++;
      const k = (byKind[q.kind] ??= { n: 0, correct: 0 });
      k.n++;
      if (ok) k.correct++;
      if (!ok || leak) misses.push({ id: q.id, kind: q.kind, person: q.person, leak, judge: v?.note ?? null, answer: a?.answer ?? null, citations: cites });
    }
    const armCalls = calls.filter((c) => c.tag.startsWith(`${arm}:`));
    const searches = armCalls.filter((c) => c.tool === "search_knowledge");
    const packs = armCalls.filter((c) => c.tool === "load_knowledge_pack");
    const charsRead = armCalls.reduce((s, c) => s + c.chars, 0);
    report[arm] = {
      questions: qs.length, missing, correct, accuracy: pct(correct, qs.length), leaks, citations_correct: `${citeOk}/${answerable}`, citation_rate: pct(citeOk, answerable),
      by_kind: byKind, gateway_calls: armCalls.length, pack_loads: packs.length, searches: searches.length, searches_per_question: +(searches.length / qs.length).toFixed(2),
      chars_read: charsRead, chars_read_per_question: Math.round(charsRead / qs.length), misses,
    };
    rows.push(`${arm}: ${correct}/${qs.length} correct (${pct(correct, qs.length)}), leaks ${leaks}, citations ${citeOk}/${answerable}, searches ${searches.length} (${(searches.length / qs.length).toFixed(2)}/q), packs ${packs.length}, chars read ${charsRead}`);
  }
  writeFileSync(join(run, "score.json"), `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${rows.join("\n")}\n`);
}

main();
