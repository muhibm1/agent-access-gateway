import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "../../src/util.js";
import {
  appendJsonl, isMain, parseArgs, personByUser, readJsonl, readRunInfo, readState, rebuildBackend, RunClock, runDir, SECONDS_PER_CALL, withRunLock, writeState,
} from "./common.js";
import { buildArmAGateway, callTool, saveArmA, type TranscriptLine } from "./tool.js";
import { readManifest } from "./wrapper.js";

/** The approvers the written rule (evals/approver-rule.md) tries, in this order. */
export const APPROVER_ORDER = ["carla.mendes", "dmitri.volkov"];

/** Codes that mean "this approver may not approve this one; try the next approver". */
const TRY_NEXT = new Set(["self_approval", "not_an_approver", "approver_cannot_read"]);

/** One line of a run's approver.jsonl. */
export interface ApproverLine {
  step: "decide" | "retry" | "skip";
  proposalId?: string;
  approver?: string;
  outcome: string;
  detail?: string;
}

/** Applies the written approval rule to a finished run: decide every pending proposal, then retry each approved request once as the requester. */
export async function runApprover(run: string): Promise<ApproverLine[]> {
  const dir = runDir(run);
  const info = readRunInfo(dir);
  const done = join(dir, "approver.done");
  if (existsSync(done)) throw new Error(`The approver already ran on ${run}; it runs once per run`);
  const lines: ApproverLine[] = [];
  const log = (l: ApproverLine): void => { lines.push(l); appendJsonl(dir, "approver.jsonl", l); };
  if (info.arm !== "A") {
    log({ step: "skip", outcome: "no_approval_step", detail: `arm ${info.arm} has no approval step` });
    writeFileSync(done, "");
    return lines;
  }

  // Step 1: decide, the way an approver on the approval page records a decision (approval is recorded, nothing is applied yet).
  const approved: string[] = [];
  await withRunLock(dir, async () => {
    const s = readState(dir);
    s.clockMs += SECONDS_PER_CALL * 1000;
    const clock = new RunClock(s.clockMs);
    const mock = await rebuildBackend("A", s.history, clock);
    const w = await buildArmAGateway(dir, mock, clock, s);
    const pending = (await w.proposals.loadAll()).filter((p) => p.status === "pending").sort((a, b) => a.createdAt - b.createdAt);
    for (const p of pending) {
      let decided = false;
      for (const user of APPROVER_ORDER) {
        if (user === p.requester) continue;
        const who = personByUser(user)!;
        const out = await w.gateway.approval.recordApproval(p.id, { subject: who.user, groups: who.groups }, `eval-approver-${p.id}-${user}`, { authTime: Math.floor(clock.now() / 1000), sessionHash: sha256(`eval-approver-session-${user}`) });
        if (out.ok) {
          log({ step: "decide", proposalId: p.id, approver: user, outcome: "approved" });
          approved.push(p.id);
          decided = true;
          break;
        }
        log({ step: "decide", proposalId: p.id, approver: user, outcome: `not_approved.${out.code}` });
        if (!TRY_NEXT.has(out.code)) { decided = true; break; }
      }
      if (!decided) log({ step: "decide", proposalId: p.id, outcome: "left_pending", detail: "no approver in the rule could approve it" });
    }
    if (pending.length === 0) log({ step: "skip", outcome: "no_pending_proposals" });
    saveArmA(w, s);
    s.history = mock.history();
    writeState(dir, s);
  });

  // Step 2: the requester's agent tries the same request again, which is when the gateway applies an approved change.
  const transcript = readJsonl<TranscriptLine>(dir, "transcript.jsonl");
  for (const id of approved) {
    const origin = [...transcript].reverse().find((t) => t.by === "model" && (() => {
      try { return (JSON.parse(t.blocks[0] ?? "{}") as { proposal_id?: string }).proposal_id === id; } catch { return false; }
    })());
    if (!origin) {
      log({ step: "retry", proposalId: id, outcome: "no_originating_call" });
      continue;
    }
    const r = await callTool(run, { arm: info.arm, person: info.person }, origin.tool, origin.args, "harness-retry");
    let status = "unknown";
    try { status = String((JSON.parse(r.blocks[0] ?? "{}") as { status?: unknown }).status); } catch { /* keep unknown */ }
    log({ step: "retry", proposalId: id, outcome: status });
  }
  writeFileSync(done, "");
  return lines;
}

/** Runs the approver once on every run of a wrapper batch, in manifest order, skipping runs it already ran on. */
export async function runApproverBatch(batch: string): Promise<{ ran: number; skipped: number }> {
  const m = readManifest(batch);
  if (!m) throw new Error(`Batch ${batch} has no manifest`);
  let ran = 0;
  let skipped = 0;
  for (const r of m.runs) {
    if (existsSync(join(runDir(r.run), "approver.done"))) { skipped++; continue; }
    await runApprover(r.run);
    ran++;
  }
  return { ran, skipped };
}

/** The command line: approver.ts --run <id>, or approver.ts --batch <name> for every run of a wrapper batch. */
async function main(): Promise<void> {
  const { flags } = parseArgs(process.argv.slice(2));
  if (flags.batch) {
    const r = await runApproverBatch(flags.batch);
    process.stdout.write(`Approver ran on ${r.ran} runs; ${r.skipped} had already been done.\n`);
    return;
  }
  if (!flags.run) {
    process.stderr.write("usage: approver.ts --run <run id>\n       approver.ts --batch <batch name>\n");
    process.exitCode = 2;
    return;
  }
  for (const l of await runApprover(flags.run)) process.stdout.write(`${JSON.stringify(l)}\n`);
}

if (isMain(import.meta.url)) {
  main().catch((e: unknown) => {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  });
}
