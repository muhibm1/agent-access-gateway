import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "..", "..");
const dockerfile = readFileSync(join(REPO, "deploy", "Dockerfile"), "utf8");

/** The instructions of the last stage (the shipped image), with line continuations joined. */
function finalStage(): string {
  const joined = dockerfile.replace(/\\\n/g, " ");
  const at = joined.lastIndexOf("\nFROM ");
  return joined.slice(at);
}

/**
 * The runtime image starts node directly. A package manager in it is a way to fetch and run code that nothing needs,
 * and it is what scanners keep flagging. The image must not carry npm, npx, corepack or yarn.
 */
describe("attack round 3: no package manager in the shipped image", () => {
  it("the final stage is the runtime stage and removes npm, npx, corepack and yarn", () => {
    const last = finalStage();
    expect(last).toMatch(/^\nFROM \S+ AS runtime/);
    const removed = [...last.matchAll(/^RUN (.*)$/gm)].map((m) => m[1]!).join(" ");
    for (const path of ["/usr/local/lib/node_modules/npm", "/usr/local/lib/node_modules/corepack", "/usr/local/bin/npm", "/usr/local/bin/npx", "/usr/local/bin/corepack", "/usr/local/bin/yarn", "/usr/local/bin/yarnpkg", "/opt/yarn-"]) {
      expect(removed, path).toContain(path);
    }
    expect(removed).toMatch(/\brm -rf\b/);
  });

  it("the start command still runs node directly, never through a package manager", () => {
    const last = finalStage();
    expect(last).toMatch(/^ENTRYPOINT \["node"\]$/m);
    expect(last).toMatch(/^CMD \["\/app\/dist\/main\.js"\]$/m);
    expect(last).not.toMatch(/^(ENTRYPOINT|CMD) .*\b(npm|npx|yarn|corepack)\b/m);
  });
});
