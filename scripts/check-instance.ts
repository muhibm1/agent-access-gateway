import { checkMain } from "../src/ops/cli.js";

// Checks a seeded instance before the gateway is pointed at it. See `--help`.
process.exitCode = await checkMain(process.argv.slice(2), process.env, (line) => { process.stdout.write(`${line}\n`); });
