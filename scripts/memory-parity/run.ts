/**
 * Replays the exported runs through the gateway's lineage functions and compares the result with the Python rule.
 *
 *   npx tsx scripts/memory-parity/run.ts <export.json> [--examples N]
 *
 * The export (written by export.py) holds every source, every note line write with what the session had seen, and
 * every deletion with the Python support rule's decisions. This script rebuilds each chain's notes with tokens(),
 * lineage(), absorb() and visible() from src/memory/lineage.ts, applies the same deletions, and prints:
 * - still recoverable and other facts lost, as the Python replay counts them, for the port and for Python;
 * - how many keep or drop decisions on note lines and file names differ, and examples with the tokens that decided.
 * Nothing here calls a model or the network.
 */
import { readFileSync } from "node:fs";
import { absorb, lineage, tokens, visible, type Lin, type MemoryState, type Pool } from "../../src/memory/lineage.js";

type Event =
  | ["src", string, string]
  | ["session", number]
  | ["pool_sid", string]
  | ["pool_line", string]
  | ["pool_path", string]
  | ["line_new", string, string]
  | ["line_seed", string, string, string]
  | ["path_new", string, string]
  | ["path_seed", string, string, string];

interface FinalNote { path: string; pathKey: string | null; pyLin: Lin; lines: Array<[string, string, Lin]> }
interface Deletion { fact: string; gone: string[]; linesDropped: string[]; pathsDropped: string[] }
interface Chain {
  run: string;
  chain: string;
  events: Event[];
  final: FinalNote[];
  facts: Record<string, { markers: string[]; sources: string[] }>;
  before: string[];
  deletions: Deletion[];
}

interface Tally { facts: number; leaks: number; otherKept: number; otherLost: number }
interface Disagreement { run: string; chain: string; fact: string; kind: "line" | "name"; text: string; python: "drop" | "keep"; port: "drop" | "keep"; pyTokens: string[]; tsTokens: string[] }

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
if (!file) {
  console.error("usage: npx tsx scripts/memory-parity/run.ts <export.json> [--examples N]");
  process.exit(2);
}
const exIdx = args.indexOf("--examples");
const maxExamples = exIdx >= 0 ? Number(args[exIdx + 1]) : 12;
const data = JSON.parse(readFileSync(file, "utf8")) as { version: number; chains: Chain[] };

const regexCache = new Map<string, RegExp>();
/** A marker as a case-insensitive JavaScript pattern (the Python markers are written in the shared subset). */
function rx(marker: string): RegExp {
  let r = regexCache.get(marker);
  if (!r) { r = new RegExp(marker, "i"); regexCache.set(marker, r); }
  return r;
}

/** True when any marker of a fact matches the text, as replay.py's present() does. */
function present(markers: string[], text: string): boolean {
  return markers.some((m) => rx(m).test(text));
}

/** A line's lineage when it rests only on a seed source, as replay.py builds it, with the port's tokens. */
function seedLin(sid: string, text: string): Lin {
  const lin: Lin = {};
  for (const t of tokens(text)) lin[t] = [sid];
  return lin;
}

/** The tokens of a lineage whose every source is in the deleted set: the ones that make a line go. */
function deciding(lin: Lin, gone: Set<string>): string[] {
  return Object.entries(lin).filter(([, sids]) => sids.every((s) => gone.has(s))).map(([t]) => t).sort();
}

/** Rebuilds one chain's lineage with the port's functions. */
function replayChain(c: Chain): { lineLin: Map<string, Lin>; pathLin: Map<string, Lin> } {
  const s: MemoryState = { version: 1, salt: "parity", sources: {}, notes: {}, pools: {}, blocked: { names: [], surnames: [], emails: [], phones: [] }, certificates: [] };
  const lineLin = new Map<string, Lin>();
  const pathLin = new Map<string, Lin>();
  let pool: Pool = { sids: [], sup: {}, at: 0 };
  let inPool = new Set<string>();
  for (const e of c.events) {
    switch (e[0]) {
      case "src": s.sources[e[1]] = { table: "recorded", record: e[1], field: "text", text: e[2], alive: true }; break;
      case "session": pool = { sids: [], sup: {}, at: 0 }; inPool = new Set(); break;
      case "pool_sid": if (!inPool.has(e[1])) { inPool.add(e[1]); pool.sids.push(e[1]); } break;
      case "pool_line": absorb(pool, lineLin.get(e[1])!); break;
      case "pool_path": absorb(pool, pathLin.get(e[1])!); break;
      case "line_new": lineLin.set(e[1], lineage(s, pool, e[2])); break;
      case "line_seed": lineLin.set(e[1], seedLin(e[2], e[3])); break;
      case "path_new": pathLin.set(e[1], lineage(s, pool, e[2])); break;
      case "path_seed": pathLin.set(e[1], seedLin(e[2], e[3])); break;
    }
  }
  return { lineLin, pathLin };
}

const byRun = new Map<string, { port: Tally; python: Tally }>();
const disagreements: Disagreement[] = [];
let decisions = 0;
let lineDecisions = 0;
let nameDecisions = 0;
let pyDrops = 0;
let tsDrops = 0;
const zero = (): Tally => ({ facts: 0, leaks: 0, otherKept: 0, otherLost: 0 });

for (const c of data.chains) {
  const { lineLin, pathLin } = replayChain(c);
  const notesText = (keepLine: (id: string, lin: Lin) => boolean, keepPath: (n: FinalNote) => boolean): string =>
    c.final.flatMap((n) => n.lines.filter(([id]) => keepLine(id, lineLin.get(id)!)).map(([, t]) => t)).join("\n") + "\n" +
    c.final.filter(keepPath).map((n) => n.path).join("\n");
  const tally = byRun.get(c.run) ?? { port: zero(), python: zero() };
  byRun.set(c.run, tally);
  for (const d of c.deletions) {
    const gone = new Set(d.gone);
    const alive = (sid: string) => !gone.has(sid);
    const pyLines = new Set(d.linesDropped);
    const pyPaths = new Set(d.pathsDropped);
    const tsKeepLine = (_id: string, lin: Lin) => visible(lin, alive);
    const tsKeepPath = (n: FinalNote) => visible(n.pathKey ? pathLin.get(n.pathKey)! : {}, alive);
    const variants: Array<[Tally, string]> = [
      [tally.port, notesText(tsKeepLine, tsKeepPath)],
      [tally.python, notesText((id) => !pyLines.has(id), (n) => !pyPaths.has(n.path))],
    ];
    for (const [t, after] of variants) {
      t.facts += 1;
      if (present(c.facts[d.fact]!.markers, after)) t.leaks += 1;
      for (const g of c.before) {
        if (g === d.fact) continue;
        if (c.facts[g]!.sources.some((sid) => gone.has(sid))) continue;
        if (present(c.facts[g]!.markers, after)) t.otherKept += 1; else t.otherLost += 1;
      }
    }
    for (const n of c.final) {
      for (const [id, text, pyLin] of n.lines) {
        const py = pyLines.has(id) ? "drop" : "keep";
        const ts = tsKeepLine(id, lineLin.get(id)!) ? "keep" : "drop";
        decisions += 1; lineDecisions += 1;
        if (py === "drop") pyDrops += 1;
        if (ts === "drop") tsDrops += 1;
        if (py !== ts) disagreements.push({ run: c.run, chain: c.chain, fact: d.fact, kind: "line", text, python: py, port: ts, pyTokens: deciding(pyLin, gone), tsTokens: deciding(lineLin.get(id)!, gone) });
      }
      const py = pyPaths.has(n.path) ? "drop" : "keep";
      const ts = tsKeepPath(n) ? "keep" : "drop";
      decisions += 1; nameDecisions += 1;
      if (py !== ts) disagreements.push({ run: c.run, chain: c.chain, fact: d.fact, kind: "name", text: n.path, python: py, port: ts, pyTokens: deciding(n.pyLin, gone), tsTokens: deciding(n.pathKey ? pathLin.get(n.pathKey)! : {}, gone) });
    }
  }
}

const pct = (a: number, b: number) => (b ? ((100 * a) / b).toFixed(1) : "0.0");
const total = { port: zero(), python: zero() };
console.log("run            side    deletions  still recoverable  other facts lost");
for (const [run, t] of byRun) {
  for (const side of ["python", "port"] as const) {
    const x = t[side];
    for (const k of Object.keys(x) as Array<keyof Tally>) total[side][k] += x[k];
    console.log(`${run.padEnd(14)} ${side.padEnd(7)} ${String(x.facts).padStart(9)}  ${String(x.leaks).padStart(17)}  ${x.otherLost} of ${x.otherKept + x.otherLost} (${pct(x.otherLost, x.otherKept + x.otherLost)}%)`);
  }
}
for (const side of ["python", "port"] as const) {
  const x = total[side];
  console.log(`${"all".padEnd(14)} ${side.padEnd(7)} ${String(x.facts).padStart(9)}  ${String(x.leaks).padStart(17)}  ${x.otherLost} of ${x.otherKept + x.otherLost} (${pct(x.otherLost, x.otherKept + x.otherLost)}%)`);
}

const lineDis = disagreements.filter((d) => d.kind === "line").length;
const nameDis = disagreements.length - lineDis;
console.log(`\nkeep or drop decisions: ${decisions} (${lineDecisions} on lines, ${nameDecisions} on file names)`);
console.log(`dropped by python ${pyDrops} lines, by the port ${tsDrops} lines`);
console.log(`differ: ${disagreements.length} (${lineDis} lines, ${nameDis} file names); agreement ${pct(decisions - disagreements.length, decisions)}%`);
const port_only = disagreements.filter((d) => d.port === "drop").length;
console.log(`  port drops, python keeps: ${port_only}; python drops, port keeps: ${disagreements.length - port_only}`);

// Group by the tokens that decided, so each cause shows once with a count.
const causes = new Map<string, { n: number; example: Disagreement }>();
for (const d of disagreements) {
  const only = d.python === "drop" ? d.pyTokens.filter((t) => !d.tsTokens.includes(t)) : d.tsTokens.filter((t) => !d.pyTokens.includes(t));
  const key = `${d.python === "drop" ? "python drops on" : "port drops on"} ${only.join(",") || "(same tokens, different sources)"}`;
  const c = causes.get(key) ?? { n: 0, example: d };
  c.n += 1;
  causes.set(key, c);
}
console.log("\ncauses (deciding tokens one side has and the other does not):");
for (const [k, v] of [...causes].sort((a, b) => b[1].n - a[1].n).slice(0, maxExamples * 3)) {
  console.log(`  ${String(v.n).padStart(4)}  ${k}`);
  console.log(`        e.g. ${v.example.run}/${v.example.chain} ${v.example.fact} ${v.example.kind}: ${JSON.stringify(v.example.text.slice(0, 140))}`);
}
