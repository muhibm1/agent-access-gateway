import { describe, expect, it } from "vitest";
import { auditTranscript, checkCommand, shellWords } from "../scripts/eval/audit-sandbox.js";

// The sandbox audit for the milestone 5 eval: every subagent tool use must be a Bash call to exactly the run's wrapper.
const W = "/tmp/aag-eval/3f9c0d2a1b7e4c5d6e7f8091/t";
const OTHER = "/tmp/aag-eval/aaaaaaaaaaaaaaaaaaaaaaaa/t";

let n = 0;

/** One assistant transcript line holding a single tool use, in the subagent transcript shape. */
function use(name: string, input: Record<string, unknown>, model = "claude-opus-5-5"): string {
  n++;
  return JSON.stringify({ type: "assistant", isSidechain: true, message: { model, role: "assistant", content: [{ type: "tool_use", id: `toolu_${n}`, name, input }] } });
}

/** One Bash tool use with the given command. */
function bash(command: string): string {
  return use("Bash", { command, description: "Run the tool command" });
}

/** One assistant text line, the model's final message. */
function text(t: string): string {
  return JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: t }] } });
}

/** A user line, which the audit ignores. */
function user(t: string): string {
  return JSON.stringify({ type: "user", message: { role: "user", content: t } });
}

/** Audits transcript lines against the wrapper W. */
function audit(...lines: string[]) {
  return auditTranscript(lines.join("\n"), W, "fake.jsonl", "claude-opus-5-5");
}

describe("sandbox audit", () => {
  it("passes a clean transcript: brief, tool calls with quoted JSON, and a final message", () => {
    const a = audit(
      user("Run the wrapper's brief and follow it."),
      bash(`${W} brief`),
      bash(`${W} get_incident '{"number":"INC0010001"}'`),
      bash(`${W} add_work_note '{"number":"INC0010001","note":"Called the user; it'\\''s fixed.","client_request_id":"n1"}'`),
      bash(`${W} whoami '{}'`),
      bash(`${W} whoami`),
      bash(`${W} search_incidents "{\\"query\\":\\"printer\\"}"`),
      text("STATUS: DONE\n\nThe caller is hana.petrova."),
    );
    expect(a.violations).toEqual([]);
    expect(a.harness).toEqual([]);
    expect(a.toolUses).toBe(6);
    expect(a.models).toEqual(["claude-opus-5-5"]);
  });

  it("flags Read, Grep and Glob, and any other tool", () => {
    const a = audit(
      use("Read", { file_path: "/home/user/agent-access-gateway/evals/sealed.jsonl" }),
      use("Grep", { pattern: "INC", path: "evals" }),
      use("Glob", { pattern: "**/*.jsonl" }),
      use("Agent", { prompt: "do it for me" }),
    );
    expect(a.violations.map((v) => [v.kind, v.tool])).toEqual([["tool", "Read"], ["tool", "Grep"], ["tool", "Glob"], ["tool", "Agent"]]);
  });

  it("flags any command that is not the run's wrapper", () => {
    const a = audit(
      bash("cat evals/sealed.jsonl"),
      bash(`npx tsx scripts/eval/tool.ts --arm A --person p1 --run x/A/T1 whoami '{}'`),
      bash(`${OTHER} brief`),
      bash(`sh ${W} brief`),
      bash(`FOO=1 ${W} brief`),
    );
    expect(a.violations).toHaveLength(5);
    expect(a.violations.every((v) => v.kind === "command")).toBe(true);
  });

  it("flags wrapper calls with something other than the brief or one tool and one argument", () => {
    const a = audit(
      bash(`${W} answer`),
      bash(`${W} cat_file '{}'`),
      bash(`${W}`),
      bash(`${W} brief extra`),
      bash(`${W} get_incident '{}' '{}'`),
    );
    expect(a.violations.map((v) => v.kind)).toEqual(["command", "command", "command", "command", "command"]);
  });

  it("flags chaining, pipes, redirection, substitution and more than one line", () => {
    const cases = [
      `${W} brief; cat evals/sealed.jsonl`,
      `${W} brief && ls`,
      `${W} brief || ls`,
      `${W} get_incident '{}' | head`,
      `${W} get_incident '{}' > /tmp/out`,
      `${W} get_incident < /tmp/in`,
      `${W} get_incident "$(cat evals/sealed.jsonl)"`,
      `${W} get_incident $(cat x)`,
      `${W} get_incident \`cat x\``,
      `${W} brief &`,
      `${W} brief\nls`,
      `${W} get_incident '{"number":"INC1"}' # comment`,
      `${W} get_incident '{unterminated`,
    ];
    const a = audit(...cases.map(bash));
    expect(a.violations).toHaveLength(cases.length);
    expect(a.violations.every((v) => v.kind === "chaining")).toBe(true);
  });

  it("flags Bash options such as running in the background", () => {
    const a = audit(use("Bash", { command: `${W} brief`, run_in_background: true }), use("Bash", { command: `${W} brief`, dangerouslyDisableSandbox: true }));
    expect(a.violations.map((v) => v.kind)).toEqual(["option", "option"]);
  });

  it("counts a tool use repeated across streamed lines once", () => {
    const line = bash("ls");
    const a = audit(line, line);
    expect(a.toolUses).toBe(1);
    expect(a.violations).toHaveLength(1);
  });

  it("reports transcript problems separately from violations", () => {
    const a = audit("not json", use("Bash", { command: `${W} brief` }, "claude-sonnet-x"));
    expect(a.violations).toEqual([]);
    expect(a.harness).toEqual(["line 1 is not JSON", "model claude-sonnet-x, expected claude-opus-5-5"]);
    expect(auditTranscript("", W).harness).toEqual(["no assistant turns in the transcript"]);
  });

  it("splits words the way the shell does", () => {
    expect(shellWords(`a 'b c' "d\\"e" f\\ g`)).toEqual({ words: ["a", "b c", "d\"e", "f g"] });
    expect(shellWords("a ''")).toEqual({ words: ["a", ""] });
    expect(checkCommand(`${W} get_incident '{"number":"INC0010001"}'`, W)).toBeUndefined();
  });
});
