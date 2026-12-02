import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { wrapUntrusted } from "./envelope.js";
import type { Pipeline, ToolOutcome } from "./pipeline.js";
import { describeTools, type ToolDef } from "./tools.js";
import type { CallerIdentity } from "./types.js";

/** Turns a pipeline outcome into an MCP tool reply: gateway facts first, record text only inside the untrusted envelope. */
export function formatOutcome(out: ToolOutcome): { content: Array<{ type: "text"; text: string }>; isError: boolean } {
  const content: Array<{ type: "text"; text: string }> = [{ type: "text", text: JSON.stringify({ ok: out.ok, ...out.meta }) }];
  if (out.untrusted !== undefined) content.push({ type: "text", text: wrapUntrusted(out.untrusted) });
  return { content, isError: !out.ok };
}

/**
 * Builds the MCP server for ONE request. The person is fixed here from the verified token, so no tool
 * argument can name someone else, and nothing is shared with any other request. The tool list is fixed:
 * there is no approve tool, no delete tool and no user administration.
 */
export function buildMcpServer(pipeline: Pipeline, tools: ToolDef[], caller: CallerIdentity, requestId: string): Server {
  const server = new Server({ name: "agent-access-gateway", version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: describeTools(tools) as unknown as Tool[] }));
  let n = 0;
  // Every call goes through the pipeline, even an unknown tool or bad arguments, so each is audited.
  server.setRequestHandler(CallToolRequestSchema, async (req) => formatOutcome(await pipeline.call(caller, `${requestId}.${++n}`, req.params.name, req.params.arguments)));
  return server;
}
