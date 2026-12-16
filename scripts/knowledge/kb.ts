/**
 * The knowledge tools of a real gateway, run from the command line as one person, for the preloaded knowledge
 * comparison (evals/knowledge/). Each call builds the gateway over the in-memory ServiceNow stand-in seeded with the
 * comparison's own articles, runs the tool through the full pipeline (rulebook, limits, audit) and prints exactly the
 * text an agent would get back over MCP. Every call is logged with its size, so the comparison can count round trips
 * and the text each arm read.
 *
 *   tsx scripts/knowledge/kb.ts pack   --as hana.petrova --log run/calls.jsonl --tag A:b1
 *   tsx scripts/knowledge/kb.ts search --as hana.petrova --query "VPN" --log run/calls.jsonl --tag B:b1
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalJWKSet } from "jose";
import { FileAuditSink } from "../../src/audit.js";
import { systemClock } from "../../src/clock.js";
import { createGateway } from "../../src/gateway.js";
import { Logger } from "../../src/log.js";
import { formatOutcome } from "../../src/mcp.js";
import type { Row } from "../../src/servicenow/client.js";
import { buildFixtures, sysIdFor } from "../../src/servicenow/mock/fixtures.js";
import { MockServiceNow } from "../../src/servicenow/mock/instance.js";

const here = dirname(fileURLToPath(import.meta.url));
export const CORPUS = join(here, "../../evals/knowledge/corpus.json");

/** The groups each comparison person's token carries. */
const GROUPS: Record<string, string[]> = { "hana.petrova": [], "alice.okafor": ["service-desk-alpha"], "ben.lindqvist": ["service-desk-bravo"] };

interface CorpusArticle { number: string; title: string; text: string; category: string; audience: string; workflow_state: string; author: string }

/** Turns the comparison's articles into kb_knowledge rows, all written well before the stability window. */
export function corpusRows(path = CORPUS): Row[] {
  const items = JSON.parse(readFileSync(path, "utf8")) as CorpusArticle[];
  return items.map((a, i) => ({
    sys_id: sysIdFor("kb_knowledge", a.number), number: a.number, short_description: a.title, text: a.text, category: a.category,
    workflow_state: a.workflow_state, audience: a.audience, author: a.author,
    sys_created_on: new Date(Date.UTC(2026, 5, 1 + (i % 28), 9)).toISOString(),
  }));
}

/** Runs one knowledge tool as a person and returns the reply text an agent sees. */
export async function runTool(person: string, tool: "load_knowledge_pack" | "search_knowledge", args: Record<string, unknown>, corpus = CORPUS): Promise<{ text: string; isError: boolean }> {
  const data = buildFixtures();
  data.kb = corpusRows(corpus);
  const mock = new MockServiceNow(systemClock, data);
  const dir = mkdtempSync(join(tmpdir(), "aag-kb-"));
  try {
    const gateway = createGateway({
      issuer: "https://login.example.test/", resource: "https://gateway.example.test/mcp", allowedAgentApps: ["agent-helpdesk"],
      keys: createLocalJWKSet({ keys: [] }), auditKey: randomBytes(32), auditSink: new FileAuditSink(join(dir, "audit.jsonl")), servicenow: mock,
      logger: new Logger(() => undefined), knowledge: {},
    });
    const caller = { subject: person, groups: GROUPS[person] ?? [], agentApp: "agent-helpdesk", scopes: ["servicenow.read"] };
    const out = formatOutcome(await gateway.pipeline.call(caller, "kb-cli", tool, args));
    return { text: out.content.map((c) => c.text).join("\n"), isError: out.isError };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Reads --name value pairs. */
function flags(argv: string[]): Record<string, string> {
  const o: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) if (argv[i]!.startsWith("--")) o[argv[i]!.slice(2)] = argv[i + 1] ?? "";
  return o;
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const f = flags(rest);
  const person = f.as;
  if (!person || (cmd !== "pack" && cmd !== "search")) {
    process.stderr.write("usage: kb.ts pack|search --as <person> [--query <words>] [--limit n] [--log file] [--tag label]\n");
    process.exit(2);
  }
  const started = Date.now();
  const tool = cmd === "pack" ? "load_knowledge_pack" : "search_knowledge";
  const args = cmd === "pack" ? {} : { query: f.query ?? "", limit: Number(f.limit ?? 5) };
  const r = await runTool(person, tool, args);
  process.stdout.write(`${r.text}\n`);
  if (f.log) appendFileSync(f.log, `${JSON.stringify({ at: new Date().toISOString(), tag: f.tag ?? "", person, tool, args, chars: r.text.length, isError: r.isError, ms: Date.now() - started })}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
