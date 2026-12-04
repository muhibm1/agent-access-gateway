import { ConfigError, type GatewaySettings, loadConfig } from "../config.js";
import { runApprover } from "../run.js";
import { type ApproverSettings, loadApproverConfig } from "./config.js";

/**
 * Starts the approval page on its own, in its own process. It shares proposals, sessions, failed sign-in counts and
 * the audit writer lock with the MCP process through the Postgres database named by GATEWAY_DATABASE_URL, and
 * appends to the same audit file (GATEWAY_AUDIT_FILE, on storage both processes can reach).
 */
async function main(): Promise<void> {
  let settings: GatewaySettings;
  let approver: ApproverSettings;
  try {
    settings = loadConfig();
    approver = loadApproverConfig();
    if (!settings.database) throw new ConfigError("The approval page cannot start:\n- GATEWAY_DATABASE_URL is required: the page shares proposals with the MCP process through the database.");
  } catch (e) {
    if (e instanceof ConfigError) {
      process.stderr.write(`${e.message}\nSee the README.\n`);
      process.exit(2);
    }
    throw e;
  }
  const { url } = await runApprover(settings, approver);
  process.stderr.write(`Approval page listening on ${url} (public address ${approver.publicUrl})\n`);
}

await main();
