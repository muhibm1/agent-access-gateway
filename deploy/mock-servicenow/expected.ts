/**
 * Prints what each of the six invented people may see in the mock ServiceNow, straight from the mock's own
 * access rules and without the gateway: the outside truth the compose and kind checks compare against.
 *   node /src/node_modules/tsx/dist/cli.mjs /src/deploy/mock-servicenow/expected.ts > expected-visibility.json
 */
import { PEOPLE } from "../../src/servicenow/mock/fixtures.js";
import { MockServiceNow } from "../../src/servicenow/mock/instance.js";

const mock = new MockServiceNow();
const out: Record<string, { visible: string[]; fields: string[] }> = {};
for (const person of Object.values(PEOPLE)) {
  const rows = mock.directView(person, "incident");
  const fields = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r)) fields.add(k);
  out[person] = { visible: rows.map((r) => r.number ?? "").filter(Boolean).sort(), fields: [...fields].sort() };
}
process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
