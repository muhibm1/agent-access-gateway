import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Puts a chown that does nothing on the PATH of a deploy script, unless this is root: only root can give a file away. */
export function fakeChown(bin: string): void {
  if (process.getuid?.() === 0) return;
  writeFileSync(join(bin, "chown"), "#!/usr/bin/env bash\n");
  chmodSync(join(bin, "chown"), 0o755);
}
