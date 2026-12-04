import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "..", "..");
const hasKubectl = spawnSync("kubectl", ["version", "--client"], { stdio: "ignore" }).status === 0;
const OVERLAYS = ["deploy/k8s/base", "deploy/k8s/overlays/kind", "deploy/k8s/overlays/example-cloud"];

/** Renders a kustomization with kubectl and returns its documents. */
function render(dir: string): string[] {
  const r = spawnSync("kubectl", ["kustomize", join(REPO, dir)], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`kubectl kustomize ${dir} failed: ${r.stderr}`);
  return r.stdout.split(/^---$/m);
}

/** The one rendered document of a kind and name. */
function find(docs: string[], kind: string, name: string): string {
  const hits = docs.filter((d) => new RegExp(`^kind: ${kind}$`, "m").test(d) && new RegExp(`^  name: ${name}$`, "m").test(d));
  expect(hits, `${kind}/${name}`).toHaveLength(1);
  return hits[0]!;
}

/** The lines under the first `key:` line of a rendered document (kustomize writes block style, so indentation is the structure). */
function block(doc: string, key: string): string {
  const lines = doc.split("\n");
  const at = lines.findIndex((l) => new RegExp(`^\\s*(- )?${key}:\\s*$`).test(l));
  if (at < 0) return "";
  const indent = lines[at]!.search(/\S/) + (lines[at]!.trimStart().startsWith("- ") ? 2 : 0);
  const out: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (l.trim() && l.search(/\S/) <= indent) break;
    out.push(l);
  }
  return out.join("\n");
}

describe.skipIf(!hasKubectl)("attack round 3: the Kubernetes kit's probes", () => {
  for (const dir of OVERLAYS) {
    it(`${dir}: liveness asks /healthz and readiness asks /readyz, for the gateway and the approval page`, () => {
      const docs = render(dir);
      for (const [name, port] of [["aag-gateway", "mcp"], ["aag-approver", "page"]] as const) {
        const d = find(docs, "Deployment", name);
        const live = block(d, "livenessProbe");
        const ready = block(d, "readinessProbe");
        expect(live, `${name} liveness`).toMatch(/path: \/healthz$/m);
        expect(live).toMatch(new RegExp(`port: ${port}$`, "m"));
        expect(ready, `${name} readiness`).toMatch(/path: \/readyz$/m);
        expect(ready).toMatch(new RegExp(`port: ${port}$`, "m"));
      }
    });
  }
});
