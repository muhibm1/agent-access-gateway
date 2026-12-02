import { seedMain } from "../src/ops/cli.js";

// Creates the test world on a ServiceNow instance. See `--help`. Never run against anything but a dedicated test instance.
process.exitCode = await seedMain(process.argv.slice(2), process.env, (line) => { process.stdout.write(`${line}\n`); });
