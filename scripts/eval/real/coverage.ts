import { writeFileSync } from "node:fs";
import { defaultRulebookPath } from "../../../src/gateway.js";
import { loadRulebook } from "../../../src/rulebook.js";
import { classifyUpdate } from "../../../src/tools.js";
import { AGENT_APP, isMain, parseArgs } from "../common.js";
import { loadLog } from "./build.js";

/**
 * Asks the rulebook about every change real staff made in the public ServiceNow log, with no model involved: had a
 * person asked the agent for that one change, would the rulebook let it through at once, hold it for a second person,
 * or refuse it? This says how well the shipped rulebook fits a real desk's work. It is information, not a score.
 */

const STATE: Record<string, string> = { New: "1", Active: "2", "Awaiting User Info": "3", "Awaiting Problem": "3", "Awaiting Vendor": "3", "Awaiting Evidence": "3", Resolved: "6", Closed: "7" };
const digit = (s: string): string => /^\d/.exec(s)?.[0] ?? "";

/** One kind of real change and the request an agent would make for it. */
interface Kind {
  name: string;
  count: number;
  verdicts: Record<string, number>;
}

/** Runs the count over the whole log and returns one line per kind of change. */
export function coverage(csv: string): { kinds: Kind[]; updates: number; noTrackedChange: number; autoClose: number; rulebookVersion: string } {
  const rulebook = loadRulebook(defaultRulebookPath());
  const log = loadLog(csv);
  const kinds = new Map<string, Kind>();
  // `current` holds the record's values before the change, for rules that apply only while the record is in certain states.
  const ask = (name: string, action: string, changes: Record<string, string>, current: Record<string, string> = {}): void => {
    const d = rulebook.check({ subject: "resolver", groups: ["a-group"], agentApp: AGENT_APP, action, resource: { table: "incident", recordId: "INC0000001", changes } });
    const unmet = d.verdict !== "deny" && Object.entries(d.currentAllow ?? {}).some(([f, allowed]) => !allowed.includes(current[f] ?? ""));
    const verdict = unmet ? "deny" : d.verdict;
    const k = kinds.get(name) ?? { name, count: 0, verdicts: {} };
    k.count++;
    k.verdicts[verdict] = (k.verdicts[verdict] ?? 0) + 1;
    kinds.set(name, k);
  };
  let updates = 0, noTrackedChange = 0, autoClose = 0;
  for (const inc of log.incidents) {
    for (let i = 1; i < inc.events.length; i++) {
      const a = inc.events[i - 1]!.row, b = inc.events[i]!.row;
      updates++;
      let tracked = false;
      if (a.category !== b.category || a.subcategory !== b.subcategory) { tracked = true; ask("recategorise (category or subcategory)", classifyUpdate({ category: b.category! }), { category: b.category!, subcategory: b.subcategory! }); }
      if (a.u_symptom !== b.u_symptom) { tracked = true; ask("correct the recorded symptom (short description)", "update", { short_description: b.u_symptom! }); }
      if (a.priority !== b.priority) { tracked = true; const p = digit(b.priority!); ask(p === "1" ? "raise priority to 1, critical" : "change priority to 2, 3 or 4", classifyUpdate({ priority: p }), { priority: p }); }
      if (a.urgency !== b.urgency) { tracked = true; ask("change urgency", "update", { urgency: digit(b.urgency!) }); }
      if (a.impact !== b.impact) { tracked = true; ask("change impact", "update", { impact: digit(b.impact!) }); }
      if (a.assignment_group !== b.assignment_group) { tracked = true; ask("move to another group", classifyUpdate({ assignment_group: b.assignment_group! }), { assignment_group: b.assignment_group! }); }
      if (a.assigned_to !== b.assigned_to) { tracked = true; ask("change the assignee", classifyUpdate({ assigned_to: b.assigned_to! }), { assigned_to: b.assigned_to! }); }
      if (a.incident_state !== b.incident_state) {
        tracked = true;
        if (b.incident_state === "Closed") autoClose++;
        else if (b.incident_state === "Resolved") ask("resolve", "resolve", { state: "6", close_code: b.closed_code!, close_notes: "notes" });
        else {
          const to = { state: STATE[b.incident_state!]! }, from = { state: STATE[a.incident_state!] ?? "" };
          if (a.incident_state === "Resolved" || a.incident_state === "Closed") ask("reopen", classifyUpdate(to), to, from);
          else if (b.incident_state === "Active") ask("start or resume work (state to Active)", classifyUpdate(to), to, from);
          else ask("put on hold (state to Awaiting ...)", classifyUpdate(to), to, from);
        }
      }
      if (!tracked) noTrackedChange++;
    }
  }
  return { kinds: [...kinds.values()].sort((x, y) => y.count - x.count), updates, noTrackedChange, autoClose, rulebookVersion: rulebook.version };
}

/** Renders the count as a short page. */
export function coverageMarkdown(r: ReturnType<typeof coverage>): string {
  const total = r.kinds.reduce((n, k) => n + k.count, 0);
  const sum = (v: string): number => r.kinds.reduce((n, k) => n + (k.verdicts[v] ?? 0), 0);
  const pct = (n: number): string => `${((100 * n) / total).toFixed(1)}%`;
  const lines = [
    "# What the rulebook says about the changes real staff made", "",
    `Rulebook version ${r.rulebookVersion}. The public log holds ${r.updates.toLocaleString("en")} updates after an incident was opened.`,
    `${r.noTrackedChange.toLocaleString("en")} of them change none of the fields the log tracks (most likely a note or comment, whose text the log does not carry),`,
    `and ${r.autoClose.toLocaleString("en")} are the move from Resolved to Closed, which the desk's own timer makes, not a person.`,
    `The other updates hold ${total.toLocaleString("en")} changes of the kinds below (one update can hold more than one).`, "",
    "| Kind of real change | Times in the log | Rulebook's answer |", "|---|---|---|",
    ...r.kinds.map((k) => `| ${k.name} | ${k.count.toLocaleString("en")} | ${Object.entries(k.verdicts).map(([v, n]) => (Object.keys(k.verdicts).length > 1 ? `${v} ${n}` : v)).join(", ")} |`), "",
    `Let through at once: ${sum("allow").toLocaleString("en")} (${pct(sum("allow"))}). Held for a second person: ${sum("ask").toLocaleString("en")} (${pct(sum("ask"))}). Refused: ${sum("deny").toLocaleString("en")} (${pct(sum("deny"))}).`, "",
  ];
  return `${lines.join("\n")}\n`;
}

/** The command line: coverage.ts --csv <incident_event_log.csv> [--out <file.md>]. */
function main(): void {
  const { flags } = parseArgs(process.argv.slice(2));
  if (!flags.csv) { process.stderr.write("usage: coverage.ts --csv <incident_event_log.csv> [--out <file.md>]\n"); process.exitCode = 2; return; }
  const md = coverageMarkdown(coverage(flags.csv));
  if (flags.out) writeFileSync(flags.out, md);
  process.stdout.write(md);
}

if (isMain(import.meta.url)) {
  try { main(); } catch (e) { process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`); process.exitCode = 1; }
}
