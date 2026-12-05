import { parseArgs } from "node:util";
import { makeCredential } from "../identity/types.js";
import { ConfigError, readSecretFile } from "../secretfile.js";
import { PEOPLE } from "../servicenow/mock/fixtures.js";
import { RestServiceNowClient } from "../servicenow/rest.js";
import { describeError } from "../log.js";
import { formatFixes, runCheck } from "./checkinstance.js";
import { runSeed } from "./seed.js";
import { buildSeedWorld, SERVICE_USER } from "./world.js";

type Out = (line: string) => void;

const COMMON = {
  instance: { type: "string" },
  "admin-token-file": { type: "string" },
  seed: { type: "string" },
  incidents: { type: "string" },
  "allow-http": { type: "boolean" },
  "write-check-path": { type: "string" },
  help: { type: "boolean" },
} as const;

/** Reads a whole number option, or throws a ConfigError naming it. */
function intOption(value: string | undefined, name: string, dflt: number): number {
  if (value === undefined) return dflt;
  if (!/^\d{1,9}$/.test(value)) throw new ConfigError(`--${name} must be a whole number.`);
  return Number(value);
}

/** Builds the admin client and credential from the options and environment; the token comes only from a file. */
function connect(values: { instance?: string | undefined; "admin-token-file"?: string | undefined; "allow-http"?: boolean | undefined; "write-check-path"?: string | undefined }, env: NodeJS.ProcessEnv) {
  const instance = values.instance ?? env.SERVICENOW_INSTANCE_URL;
  if (!instance) throw new ConfigError("Name the instance with --instance or SERVICENOW_INSTANCE_URL.");
  const tokenFile = values["admin-token-file"] ?? env.SERVICENOW_ADMIN_TOKEN_FILE;
  if (!tokenFile) throw new ConfigError("Name the administrator's token file with --admin-token-file or SERVICENOW_ADMIN_TOKEN_FILE.");
  const token = readSecretFile(tokenFile, "administrator token file").trim();
  let client: RestServiceNowClient;
  try {
    const writeCheckPath = values["write-check-path"] ?? env.SERVICENOW_WRITE_CHECK_PATH;
    client = new RestServiceNowClient({ baseUrl: instance, ...(values["allow-http"] ? { allowInsecureHttp: true } : {}), ...(writeCheckPath ? { writeCheckPath } : {}) });
  } catch (e) {
    throw new ConfigError(e instanceof Error ? e.message : "The instance address is not valid.");
  }
  return { client, admin: makeCredential("admin", token, null) };
}

/** Runs the seed command. Returns the exit code: 0 done, 1 failed, 2 bad settings. */
export async function seedMain(argv: string[], env: NodeJS.ProcessEnv, out: Out): Promise<number> {
  try {
    const { values } = parseArgs({ args: argv, options: { ...COMMON, "dry-run": { type: "boolean" } }, strict: true });
    if (values.help) {
      out("Usage: seed-servicenow --instance <url> --admin-token-file <path> [--seed <n>] [--incidents <n>] [--dry-run] [--allow-http]");
      out("Creates the test world (six people, groups, roles, ACL notes, incidents, articles, change requests) as the administrator. Safe to run again: nothing that exists is created twice. --dry-run reads the instance and prints the plan without writing.");
      return 0;
    }
    const { client, admin } = connect(values, env);
    const world = buildSeedWorld({ seed: intOption(values.seed, "seed", 1), incidents: intOption(values.incidents, "incidents", 300) });
    const report = await runSeed({ client, admin, world, dryRun: values["dry-run"] === true, log: out });
    return report.refused.length ? 1 : 0;
  } catch (e) {
    if (e instanceof ConfigError || (e instanceof TypeError && "code" in e)) { out(`Settings problem: ${(e as Error).message}`); return 2; }
    out(`Seeding stopped: ${describeError(e)}`);
    return 1;
  }
}

/** Runs the check command. Returns the exit code: 0 all good, 1 fixes needed or the instance could not be checked, 2 bad settings. */
export async function checkMain(argv: string[], env: NodeJS.ProcessEnv, out: Out): Promise<number> {
  try {
    const { values } = parseArgs({ args: argv, options: { ...COMMON, "people-token-dir": { type: "string" }, "gateway-user": { type: "string" }, sample: { type: "string" } }, strict: true });
    if (values.help) {
      out("Usage: check-instance --instance <url> --admin-token-file <path> --people-token-dir <dir> [--gateway-user <name>] [--seed <n>] [--incidents <n>] [--sample <n>] [--write-check-path <path>] [--allow-http]");
      out("Checks a seeded instance: each test person's own reads against what they should see, roles and groups, and that the gateway's account is not an administrator. Prints a table of fixes. Exit 0 when nothing needs fixing.");
      return 0;
    }
    const { client, admin } = connect(values, env);
    const dir = values["people-token-dir"] ?? env.SERVICENOW_PEOPLE_TOKEN_DIR;
    if (!dir) throw new ConfigError("Name the folder of per-person token files with --people-token-dir or SERVICENOW_PEOPLE_TOKEN_DIR.");
    const people: Record<string, ReturnType<typeof makeCredential>> = {};
    for (const person of Object.values(PEOPLE)) people[person] = makeCredential(person, readSecretFile(`${dir}/${person}.token`, `token file for ${person}`).trim(), null);
    const world = buildSeedWorld({ seed: intOption(values.seed, "seed", 1), incidents: intOption(values.incidents, "incidents", 300) });
    const report = await runCheck({ client, admin, people, world, gatewayUser: values["gateway-user"] ?? SERVICE_USER, sample: intOption(values.sample, "sample", 40), log: out });
    out("");
    out(formatFixes(report.fixes));
    return report.ok ? 0 : 1;
  } catch (e) {
    if (e instanceof ConfigError || (e instanceof TypeError && "code" in e)) { out(`Settings problem: ${(e as Error).message}`); return 2; }
    out(`The instance could not be checked: ${describeError(e)}`);
    return 1;
  }
}
