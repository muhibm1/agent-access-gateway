import type { GatewaySettings } from "./config.js";
import type { PauseState } from "./pause.js";
import { buildRuntime, type RuntimeOverrides } from "./run.js";

/** What an admin command printed and how it ended. */
export interface AdminResult {
  code: number;
  output: string;
}

const USAGE = "Usage: npm run admin -- status\n       npm run admin -- pause --by <operator> --reason <text>\n       npm run admin -- resume --by <operator> --reason <text>\n";

/** Reads one --name value from the arguments. */
function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

/** Describes the switch in one line. */
function describe(s: PauseState): string {
  if (s.changedAt === null) return "running (never paused)";
  return `${s.paused ? "paused" : "running"} since ${new Date(s.changedAt).toISOString()} by ${s.changedBy ?? "unknown"}: ${s.reason ?? ""}`;
}

/**
 * Shows, sets or clears the pause switch in the shared database. Every process reads the switch on every call, so a
 * pause stops new calls and approval decisions everywhere; calls already running finish. Each change is audited.
 */
export async function adminCommand(args: string[], settings: GatewaySettings, o: RuntimeOverrides = {}): Promise<AdminResult> {
  const verb = args[0];
  if (verb !== "status" && verb !== "pause" && verb !== "resume") return { code: 2, output: USAGE };
  if (!settings.database) return { code: 2, output: "The pause switch lives in the shared database: set GATEWAY_DATABASE_URL.\n" };
  const by = flag(args, "by") ?? "";
  const reason = flag(args, "reason") ?? "";
  if (verb !== "status" && (!by.trim() || !reason.trim())) return { code: 2, output: USAGE };
  const { gateway, db } = await buildRuntime(settings, o);
  try {
    if (verb === "status") return { code: 0, output: `${describe(await gateway.pause.state())}\n` };
    const s = await gateway.pause.set(verb === "pause", by, reason);
    return { code: 0, output: `${describe(s)}\n` };
  } catch (e) {
    return { code: 1, output: `${(e as Error).name === "PauseNotRecordedError" ? (e as Error).message : "The pause switch could not be changed."}\n` };
  } finally {
    await gateway.shared?.proposals.flush();
    await db?.close();
  }
}
