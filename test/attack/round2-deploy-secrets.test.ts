import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fakeChown } from "./fake-chown.js";

const REPO = join(import.meta.dirname, "..", "..");
const ADMIN_PW = "ADMINPW-SENTINEL-41d7";
const BEARER = "BEARER-SENTINEL-9c2e";

let dir: string | undefined;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

/**
 * Fake curl and openssl on the PATH. curl logs its command line (what every local user can read in the process
 * list) and answers like Keycloak's admin API. openssl logs the permission bits of the file its output is being
 * written to, at the moment the secret is written, then hands over to the real openssl.
 */
function fakeBin(root: string): { bin: string; log: string } {
  const bin = join(root, "bin");
  mkdirSync(bin);
  const log = join(root, "calls.log");
  writeFileSync(join(bin, "curl"), `#!/usr/bin/env bash
printf 'ARGV' >> "$FAKE_LOG"; for a in "$@"; do printf ' %s' "$a" >> "$FAKE_LOG"; done; printf '\\n' >> "$FAKE_LOG"
case "$*" in
  *openid-connect/token*) cat > /dev/null; echo '{"access_token":"${BEARER}"}' ;;
  *'clients?clientId='*) echo '[{"id":"client-uuid"}]' ;;
  *) cat > "$FAKE_LOG.put" ;;
esac
`);
  writeFileSync(join(bin, "openssl"), `#!/usr/bin/env bash
if [ "$1" = "rand" ] && [ -f "/proc/$$/fd/1" ]; then printf 'MODE %s\\n' "$(stat -L -c '%a' /proc/$$/fd/1)" >> "$FAKE_LOG"; fi
exec /usr/bin/openssl "$@"
`);
  chmodSync(join(bin, "curl"), 0o755);
  chmodSync(join(bin, "openssl"), 0o755);
  fakeChown(bin);
  return { bin, log };
}

/** Runs a copy of a compose script in a scratch folder, with the fakes first on the PATH and a typical umask. */
function run(script: string, args: string[], root: string, bin: string, log: string): { status: number | null; out: string } {
  const r = spawnSync("bash", ["-c", `umask 022; exec bash "$0" "$@"`, join(root, "compose", script), ...args], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, FAKE_LOG: log },
    stdio: ["ignore", "pipe", "pipe"], encoding: "utf8",
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/** Lays out a copy of deploy/compose with a .local folder like the one make-local-secrets.sh leaves. */
function composeCopy(): string {
  const root = mkdtempSync(join(tmpdir(), "aag-deploy-"));
  dir = root;
  mkdirSync(join(root, "compose", ".local", "secrets"), { recursive: true });
  mkdirSync(join(root, "compose", ".local", "tls"), { recursive: true });
  for (const f of ["rotate-secret.sh", "make-local-secrets.sh", "docker-compose.yml"]) copyFileSync(join(REPO, "deploy", "compose", f), join(root, "compose", f));
  // The script runs as root, which may write to a read only file. Anyone else needs the right to.
  writeFileSync(join(root, "compose", ".local", "keycloak.env"), `KC_BOOTSTRAP_ADMIN_USERNAME=admin\nKC_BOOTSTRAP_ADMIN_PASSWORD=${ADMIN_PW}\nAAG_GATEWAY_CLIENT_SECRET=old\n`, { mode: process.getuid?.() === 0 ? 0o400 : 0o600 });
  writeFileSync(join(root, "compose", ".local", "tls", "ca.crt"), "not a real certificate\n");
  writeFileSync(join(root, "compose", ".local", "secrets", "gateway-client-secret"), "old\n", { mode: 0o400 });
  return root;
}

/** The modes the fake openssl saw secrets being written with. */
function modes(log: string): string[] {
  return readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("MODE ")).map((l) => l.slice(5));
}

describe("attack round 2: the local secret scripts", () => {
  it("rotating a client secret keeps the Keycloak admin password and token off every command line, and never writes a secret readable by others", () => {
    const root = composeCopy();
    const { bin, log } = fakeBin(root);
    const r = run("rotate-secret.sh", ["gateway-client-secret"], root, bin, log);
    expect(r.out).toContain("changed the secret of client agent-access-gateway at Keycloak");
    expect(r.status).toBe(0);
    const calls = readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("ARGV"));
    expect(calls).toHaveLength(3);
    for (const c of calls) {
      expect(c).not.toContain(ADMIN_PW);
      expect(c).not.toContain(BEARER);
    }
    const written = modes(log);
    expect(written.length).toBeGreaterThan(0);
    for (const m of written) expect(m.slice(1)).toBe("00");
    // The new secret still reaches Keycloak and keycloak.env.
    const secret = readFileSync(join(root, "compose", ".local", "secrets", "gateway-client-secret"), "utf8").trim();
    expect(readFileSync(`${log}.put`, "utf8")).toContain(secret);
    expect(readFileSync(join(root, "compose", ".local", "keycloak.env"), "utf8")).toContain(`AAG_GATEWAY_CLIENT_SECRET=${secret}`);
  });

  it("rotating the audit key never writes it readable by others, even for a moment", () => {
    const root = composeCopy();
    const { bin, log } = fakeBin(root);
    const r = run("rotate-secret.sh", ["audit.key"], root, bin, log);
    expect(r.status).toBe(0);
    expect(modes(log)).toEqual(["600"]);
  });

  it("making the local secrets never writes one readable by others, even for a moment", () => {
    const root = composeCopy();
    rmSync(join(root, "compose", ".local"), { recursive: true, force: true });
    const { bin, log } = fakeBin(root);
    const r = run("make-local-secrets.sh", [], root, bin, log);
    expect(r.out).toContain("made local test secrets");
    expect(r.status).toBe(0);
    const written = modes(log);
    expect(written.length).toBeGreaterThanOrEqual(5);
    for (const m of written) expect(m.slice(1)).toBe("00");
    // keycloak.env holds the admin password and both client secrets.
    const env = spawnSync("stat", ["-c", "%a", join(root, "compose", ".local", "keycloak.env")], { encoding: "utf8" }).stdout.trim();
    expect(env).toBe("400");
  });
});
