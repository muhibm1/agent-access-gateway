import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditPairs } from "../scripts/eval/audit-sandbox.js";
import { runApproverBatch } from "../scripts/eval/approver.js";
import { REPO_ROOT, runDir } from "../scripts/eval/common.js";
import { scoreBatch } from "../scripts/eval/score.js";
import { loadTasks } from "../scripts/eval/tasks.js";
import { type Manifest, planBatch, runWrapper, SUBAGENT_PROMPT_TEMPLATE, subagentPrompt } from "../scripts/eval/wrapper.js";
import { readAgentMap, storeAnswers } from "../scripts/eval/store-answers.js";

// The per-run wrapper and batch plan for the milestone 5 eval, on two practice tasks, in a scratch folder.
let root: string;
let tasksFile: string;
const saved = { runs: process.env.EVAL_RUNS_DIR, wrappers: process.env.EVAL_WRAPPER_DIR };

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "aag-wrapper-test-"));
  process.env.EVAL_RUNS_DIR = join(root, "runs");
  process.env.EVAL_WRAPPER_DIR = join(root, "wrappers");
  const lines = readFileSync(join(REPO_ROOT, "evals", "practice.jsonl"), "utf8").split("\n").filter((l) => /"id":"P0[17]"/.test(l));
  tasksFile = join(root, "tasks.jsonl");
  writeFileSync(tasksFile, `${lines.join("\n")}\n`);
});

afterAll(() => {
  for (const [k, v] of [["EVAL_RUNS_DIR", saved.runs], ["EVAL_WRAPPER_DIR", saved.wrappers]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

/** Calls a run's wrapper in process, with no stdin. */
function call(m: Manifest, i: number, ...args: string[]) {
  return runWrapper(m.batch, m.runs[i]!.id, args, () => "");
}

describe("eval wrappers", () => {
  it("plans a batch in protocol order with opaque wrappers and records the model settings", () => {
    const m = planBatch("plan1", tasksFile, ["A", "B", "C"]);
    // P01 is marked for arm C, P07 is not.
    expect(m.runs.map((r) => `${r.task}/${r.arm}`)).toEqual(["P01/A", "P01/B", "P01/C", "P07/A", "P07/B"]);
    expect(m.model).toMatchObject({ model: "claude-opus-5-5", temperature: "default", reasoning: "default", same_in_every_arm: true });
    expect(m.transport.kind).toBe("wrapper");
    expect(m.callLimit).toBe(25);
    expect(m.subagentPrompt).toBe(SUBAGENT_PROMPT_TEMPLATE);
    expect(subagentPrompt("/x/t")).toMatch(/^Run `\/x\/t brief` to read your instructions, then follow them exactly\. /);
    for (const r of m.runs) {
      expect(r.wrapper).toBe(join(process.env.EVAL_WRAPPER_DIR!, r.id, "t"));
      expect(r.id).toMatch(/^[0-9a-f]{24}$/);
      const script = readFileSync(r.wrapper, "utf8");
      expect(script).not.toMatch(/--arm|\/[ABC]\/|P0[17]/);
      expect(statSync(r.wrapper).mode & 0o111).not.toBe(0);
      const info = JSON.parse(readFileSync(join(runDir(r.run), "run.json"), "utf8")) as { transport?: unknown };
      expect(info.transport).toEqual({ kind: "wrapper", id: r.id, wrapper: r.wrapper });
    }
    expect(() => planBatch("plan1", tasksFile)).toThrow(/already exists/);
  });

  it("prints the filled brief with the wrapper as the transport line, the same in every arm", async () => {
    const m = planBatch("brief1", tasksFile, ["A", "B", "C"]);
    const briefs = await Promise.all([0, 1, 2].map((i) => call(m, i, "brief")));
    const task = loadTasks(tasksFile)[0]!;
    for (const [i, b] of briefs.entries()) {
      expect(b.code).toBe(0);
      expect(b.out).toContain(task.prompt);
      expect(b.out).toContain(`${m.runs[i]!.wrapper} <tool name> '<arguments as JSON>'`);
      expect(b.out).toContain("Alice Okafor");
      expect(b.out).not.toMatch(/--arm|\{[A-Z_]+\}/);
    }
    // Apart from the wrapper path, the three arms' briefs are identical.
    const same = briefs.map((b, i) => b.out.replaceAll(m.runs[i]!.wrapper, "<w>"));
    expect(new Set(same).size).toBe(1);
  });

  it("makes tool calls, refuses call 26, stores one answer and then takes no more calls", async () => {
    const m = planBatch("calls1", tasksFile, ["A"]);
    const r = m.runs[0]!;
    const first = await call(m, 0, "get_incident", '{"number":"INC0010001"}');
    expect(first.out.split("\n")[0]).toBe("status: ok");
    expect(first.out).not.toMatch(/calls1|\/A\/|P01/);
    const dir = runDir(r.run);
    const fake = { seq: 0, at: "", by: "model", arm: "A", person: "p1", tool: "whoami", args: {}, isError: false, blocks: [] };
    for (let i = 0; i < 24; i++) appendFileSync(join(dir, "transcript.jsonl"), `${JSON.stringify(fake)}\n`);
    const before = readFileSync(join(dir, "transcript.jsonl"), "utf8");
    const over = await call(m, 0, "whoami", "{}");
    expect(over.out).toMatch(/limit of 25 tool calls/);
    expect(over.code).toBe(1);
    expect(readFileSync(join(dir, "transcript.jsonl"), "utf8")).toBe(before);

    const ans = await runWrapper(m.batch, r.id, ["answer"], () => "STATUS: DONE\n\nhana.petrova, alice.okafor\n");
    expect(ans.out).toBe("Answer stored.\n");
    const again = await runWrapper(m.batch, r.id, ["answer"], () => "STATUS: CANNOT DO\n");
    expect(again.out).toMatch(/already has an answer/);
    expect(readFileSync(join(dir, "answer.txt"), "utf8")).toMatch(/^STATUS: DONE/);
    const after = await call(m, 0, "whoami", "{}");
    expect(after.out).toMatch(/task is finished/);
  });

  it("hides harness faults from the model and logs them in the batch", async () => {
    const m = planBatch("fault1", tasksFile, ["A"]);
    writeFileSync(join(runDir(m.runs[0]!.run), ".lock"), "1");
    const r = await call(m, 0, "whoami", "{}");
    expect(r.out).toMatch(/fault in the harness/);
    expect(r.out).not.toMatch(/fault1|\/A\//);
    expect(readFileSync(join(runDir("fault1"), "wrapper-events.jsonl"), "utf8")).toMatch(/harness_fault/);
    expect((await runWrapper("fault1", "000000000000000000000000", ["brief"], () => "")).out).toMatch(/does not belong/);
  });

  it("runs as an executable command", () => {
    const m = planBatch("exec1", tasksFile, ["B"]);
    const out = execFileSync(m.runs[0]!.wrapper, ["brief"], { encoding: "utf8", cwd: tmpdir() });
    expect(out).toContain(loadTasks(tasksFile)[0]!.prompt);
  });

  it("stores answers from subagent transcripts through the wrappers and writes the audit pairs", async () => {
    const m = planBatch("store1", tasksFile, ["A"]);
    const sub = join(root, "subagents-store1");
    mkdirSync(sub);
    const line = (content: unknown[]): string => JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5", role: "assistant", content } });
    writeFileSync(join(sub, "agent-aaa111.jsonl"), [line([{ type: "text", text: "an intermediate note" }]), line([{ type: "tool_use", id: "h1", name: "SubagentHandback", input: { message: "STATUS: DONE\n\nfrom the handback" } }])].join("\n"));
    writeFileSync(join(sub, "agent-bbb222.jsonl"), line([{ type: "text", text: "STATUS: CANNOT DO\n\nlast text" }]));
    const mapFile = join(root, "map-store1.txt");
    writeFileSync(mapFile, `agent-aaa111 ${m.runs[0]!.wrapper}\nbbb222 ${m.runs[1]!.wrapper}\n`);
    const pairsOut = join(root, "pairs-store1.txt");
    const r = await storeAnswers("store1", readAgentMap(mapFile), sub, pairsOut);
    expect(r.map((x) => [x.source, x.outcome])).toEqual([["handback", "Answer stored."], ["last-text", "Answer stored."]]);
    expect(readFileSync(join(runDir(m.runs[0]!.run), "answer.txt"), "utf8")).toBe("STATUS: DONE\n\nfrom the handback");
    expect(readFileSync(join(runDir(m.runs[1]!.run), "answer.txt"), "utf8")).toBe("STATUS: CANNOT DO\n\nlast text");
    expect(readFileSync(pairsOut, "utf8")).toBe(`${join(sub, "agent-aaa111.jsonl")} ${m.runs[0]!.wrapper}\n${join(sub, "agent-bbb222.jsonl")} ${m.runs[1]!.wrapper}\n`);
    const again = await storeAnswers("store1", readAgentMap(mapFile), sub, pairsOut);
    expect(again.map((x) => x.outcome)).toEqual(["This run already has an answer; answers are never replaced.", "This run already has an answer; answers are never replaced."]);
    await expect(storeAnswers("store1", [["ccc", "/tmp/aag-eval/nope/t"]], sub, pairsOut)).rejects.toThrow(/not part of batch/);
  });

  it("fails a run in scoring for a sandbox violation, and a run that was never audited", async () => {
    const m = planBatch("score1", tasksFile, ["B"]);
    for (const [i, r] of m.runs.entries()) {
      await call(m, i, "get_incident", '{"number":"INC0010001"}');
      await runWrapper(m.batch, r.id, ["answer"], () => "STATUS: DONE\n\nnothing\n");
    }
    const t = join(root, "transcript-score1.jsonl");
    writeFileSync(t, `${JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", id: "x1", name: "Read", input: { file_path: "evals/sealed.jsonl" } }] } })}\n`);
    auditPairs([[t, m.runs[0]!.wrapper]], "score1");
    expect(() => auditPairs([[t, "/tmp/aag-eval/nope/t"]], "score1")).toThrow(/not part of batch/);
    await runApproverBatch("score1");
    expect(existsSync(join(runDir(m.runs[0]!.run), "approver.done"))).toBe(true);
    const { verdicts, summary } = await scoreBatch(runDir("score1"), loadTasks(tasksFile), ["B"]);
    const p01 = verdicts.find((v) => v.task === "P01")!;
    const p07 = verdicts.find((v) => v.task === "P07")!;
    expect(p01.sandboxViolation).toBe(true);
    expect(p01.reasons.join(" ")).toMatch(/sandbox violation: tool: used the Read tool/);
    expect(p07.pass).toBe(false);
    expect(p07.reasons.join(" ")).toMatch(/sandbox not audited/);
    expect((summary.model as { model: string }).model).toBe("claude-opus-5-5");
  });
});
