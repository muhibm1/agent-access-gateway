import { isMain, parseArgs } from "./common.js";
import { KINDS, loadTasks } from "./tasks.js";

/** The command line: check-tasks.ts <task file> [--expect-count 150] [--expect-arm-c 50]; prints counts by person and kind. */
function main(): void {
  const { flags, rest } = parseArgs(process.argv.slice(2));
  const file = rest[0];
  if (!file) {
    process.stderr.write("usage: check-tasks.ts <task file> [--expect-count N] [--expect-arm-c N]\n");
    process.exitCode = 2;
    return;
  }
  const tasks = loadTasks(file);
  const table: Record<string, Record<string, number>> = {};
  for (const t of tasks) {
    const row = (table[t.person] ??= Object.fromEntries(KINDS.map((k) => [k, 0])));
    row[t.kind] = (row[t.kind] ?? 0) + 1;
  }
  process.stdout.write(`${tasks.length} tasks, ${tasks.filter((t) => t.arm_c).length} marked for arm C\n`);
  for (const [p, row] of Object.entries(table).sort()) process.stdout.write(`${p}: ${KINDS.map((k) => `${k} ${row[k]}`).join(", ")}\n`);
  const problems: string[] = [];
  if (flags["expect-count"] && tasks.length !== Number(flags["expect-count"])) problems.push(`expected ${flags["expect-count"]} tasks`);
  if (flags["expect-arm-c"] && tasks.filter((t) => t.arm_c).length !== Number(flags["expect-arm-c"])) problems.push(`expected ${flags["expect-arm-c"]} tasks marked arm_c`);
  if (problems.length) {
    process.stderr.write(`${problems.join("\n")}\n`);
    process.exitCode = 1;
  } else process.stdout.write("OK\n");
}

if (isMain(import.meta.url)) {
  try { main(); } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
}
