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
    // A sequence under the key may sit at the key's own indentation ("key:" then "- item").
    const sameLevelItem = l.search(/\S/) === indent && l.trimStart().startsWith("- ");
    if (l.trim() && l.search(/\S/) <= indent && !sameLevelItem) break;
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

describe.skipIf(!hasKubectl)("attack round 3: who may reach the gateway and the approval page", () => {
  it("deploy/k8s/base admits only namespaces labelled aag.io/ingress=true, on ports 8787 and 8788", () => {
    const policy = find(render("deploy/k8s/base"), "NetworkPolicy", "aag-ingress");
    const ingress = block(policy, "ingress");
    // Every rule names its sources: a rule with ports and no "from" admits any source at all.
    const rules = ingress.split(/^ {2}- /m).filter((r) => r.trim());
    expect(rules.length).toBeGreaterThan(0);
    for (const r of rules) expect(r).toMatch(/from:/);
    expect(block(policy, "from")).toMatch(/namespaceSelector:\s*\n\s*matchLabels:\s*\n\s*aag\.io\/ingress: "true"/);
    expect(ingress).not.toMatch(/ipBlock/);
    expect(ingress).toMatch(/port: 8787/);
    expect(ingress).toMatch(/port: 8788/);
  });

  it("deploy/k8s/overlays/kind admits its test client, and still only from a labelled namespace or that pod", () => {
    const docs = render("deploy/k8s/overlays/kind");
    const policy = find(docs, "NetworkPolicy", "aag-ingress");
    const from = block(policy, "from");
    expect(from).toMatch(/aag\.io\/ingress: "true"/);
    expect(from).toMatch(/podSelector:\s*\n\s*matchLabels:\s*\n\s*app\.kubernetes\.io\/name: aag-test-client/);
    expect(from).not.toMatch(/namespaceSelector: \{\}/);
    // The test client really carries the label the rule admits.
    expect(block(find(docs, "Pod", "test-client"), "labels")).toMatch(/app\.kubernetes\.io\/name: aag-test-client/);
  });
});
