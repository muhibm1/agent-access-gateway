import { adminCommand } from "./admin.js";
import { ConfigError, loadConfig } from "./config.js";

/** Runs one admin command (status, pause or resume) from the command line with the gateway's own settings. */
async function main(): Promise<void> {
  let settings;
  try {
    settings = loadConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      process.stderr.write(`${e.message}\nSee the README.\n`);
      process.exit(2);
    }
    throw e;
  }
  const r = await adminCommand(process.argv.slice(2), settings);
  (r.code === 0 ? process.stdout : process.stderr).write(r.output);
  process.exit(r.code);
}

await main();
