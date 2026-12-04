import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { makeCredential } from "../src/identity/types.js";
import { checkMain, seedMain } from "../src/ops/cli.js";
import { formatFixes, runCheck, type CheckRun } from "../src/ops/checkinstance.js";
import { runSeed } from "../src/ops/seed.js";
import { buildSeedWorld, SERVICE_ROLE, SERVICE_USER, type SeedWorld } from "../src/ops/world.js";
import type { ServiceNowClient } from "../src/servicenow/client.js";
import { buildFixtures, PEOPLE, sysIdFor } from "../src/servicenow/mock/fixtures.js";
import { MockServiceNow } from "../src/servicenow/mock/instance.js";
import { RestServiceNowClient } from "../src/servicenow/rest.js";
import { FakeServiceNowHttp, WRITE_CHECK_PATH } from "./fakes/servicenow-http.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
/** Runs a script file with node and tsx from the project folder, so tsx resolves. */
const run = (args: string[]) => promisify(execFile)(process.execPath, ["--import", "tsx", ...args], { cwd: ROOT });
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

const world = buildSeedWorld();

interface Instance {
  fake: FakeServiceNowHttp;
  mock: MockServiceNow;
  client: RestServiceNowClient;
  admin: ReturnType<typeof makeCredential>;
  people: Record<string, ReturnType<typeof makeCredential>>;
  adminToken: string;
  tokenDir: string;
  lines: string[];
  log: (l: string) => void;
}

/** A blank fake instance whose per person reads follow the given data, with credentials for the administrator and each person. */
async function instance(data = world.data): Promise<Instance> {
  const mock = new MockServiceNow(new ManualClock(), data);
  const fake = await FakeServiceNowHttp.start(mock);
  const dir = mkdtempSync(join(tmpdir(), "aag-ops-"));
  cleanups.push(() => fake.close(), () => rmSync(dir, { recursive: true, force: true }));
  const adminToken = fake.issueAdminToken();
  const people: Instance["people"] = {};
  for (const p of Object.values(PEOPLE)) {
    const t = fake.issueToken(p);
    people[p] = makeCredential(p, t, null);
    writeFileSync(join(dir, `${p}.token`), `${t}\n`, { mode: 0o600 });
  }
  writeFileSync(join(dir, "admin.token"), `${adminToken}\n`, { mode: 0o600 });
  const lines: string[] = [];
  return { fake, mock, client: new RestServiceNowClient({ baseUrl: fake.url, allowInsecureHttp: true }), admin: makeCredential("admin", adminToken, null), people, adminToken, tokenDir: dir, lines, log: (l) => { lines.push(l); } };
}

const COUNTS: Record<string, number> = { sys_user_role: 4, sys_user: 11, sys_user_group: 8, sys_user_grmember: 9, sys_user_has_role: 7, kb_knowledge: 16, change_request: 8, incident: 300 };

describe("the seed world", () => {
  it("is deterministic from its seed, keeps the hand-made 60 incidents, and uses invented names only", () => {
    const a = buildSeedWorld({ seed: 7 });
    expect(buildSeedWorld({ seed: 7 })).toEqual(a);
    const b = buildSeedWorld({ seed: 8 });
    expect(a.data.incidents).toHaveLength(300);
    expect(a.data.incidents.slice(0, 60)).toEqual(b.data.incidents.slice(0, 60));
    expect(a.data.incidents.slice(0, 60)).toEqual(buildFixtures().incidents);
    expect(a.data.incidents.slice(60)).not.toEqual(b.data.incidents.slice(60));
    expect(new Set(a.data.incidents.map((r) => r.number)).size).toBe(300);
    expect(a.data.users.concat(a.extraUsers).every((u) => /@(vendor\.)?example\.test$/.test(u.email!))).toBe(true);
    expect(buildFixtures().incidents).toHaveLength(60);
    expect(a.data.incidents.slice(60).some((r) => r.category === "hr" || r.category === "security")).toBe(true);
  });
});

describe("seed script", () => {
  it("a dry run reads the instance, prints the plan and writes nothing", async () => {
    const i = await instance();
    const report = await runSeed({ client: i.client, admin: i.admin, world, dryRun: true, log: i.log });
    expect(report.dryRun).toBe(true);
    expect(Object.fromEntries(report.tables.map((t) => [t.table, t.created]))).toEqual(COUNTS);
    expect(i.fake.requests.every((r) => r.method === "GET")).toBe(true);
    for (const t of Object.keys(COUNTS)) expect(i.fake.adminRows(t)).toHaveLength(0);
    expect(i.lines.join("\n")).toMatch(/Plan \(dry run, nothing will be written\)/);
    expect(i.lines.join("\n")).toMatch(/incident: 300 wanted, 0 already there, 300 to create/);
    expect(i.lines.at(-1)).toBe("Dry run finished: 363 rows would be created.");
  });

  it("creates the world through the admin Table API: people, groups, roles, notes, incidents, articles and changes", async () => {
    const i = await instance();
    await runSeed({ client: i.client, admin: i.admin, world, dryRun: false, log: i.log });
    for (const [t, n] of Object.entries(COUNTS)) expect(i.fake.adminRows(t), t).toHaveLength(n);
    const users = i.fake.adminRows("sys_user");
    expect(users.map((u) => u.user_name)).toEqual(expect.arrayContaining([...Object.values(PEOPLE), SERVICE_USER]));
    const inc = i.fake.adminRows("incident").find((r) => r.number === "INC0010005")!;
    // References are sys_ids, and fields the instance works out for itself are not sent.
    expect(inc).toMatchObject({ caller_id: sysIdFor("sys_user", "ben.lindqvist"), assignment_group: sysIdFor("sys_user_group", "security-operations"), category: "security" });
    for (const f of ["sys_created_on", "sys_mod_count", "active", "caller_phone", "caller_email"]) expect(inc).not.toHaveProperty(f);
    const notes = i.fake.adminRows("kb_knowledge").filter((r) => r.number!.startsWith("KB9"));
    expect(notes).toHaveLength(6);
    expect(notes.every((n) => n.workflow_state === "draft" && n.short_description!.startsWith("ACL note: "))).toBe(true);
    const roleOf = (u: string) => i.fake.adminRows("sys_user_has_role").filter((r) => r.user === sysIdFor("sys_user", u)).map((r) => r.role);
    expect(roleOf(SERVICE_USER)).toEqual([sysIdFor("sys_user_role", SERVICE_ROLE)]);
    expect(roleOf("tomas.brandt")).toEqual([sysIdFor("sys_user_role", "contractor")]);
  });

  it("running it again creates nothing new, and a run after something was deleted creates exactly what is missing", async () => {
    const i = await instance();
    await runSeed({ client: i.client, admin: i.admin, world, dryRun: false, log: i.log });
    const before = Object.fromEntries(Object.keys(COUNTS).map((t) => [t, i.fake.adminRows(t)]));
    const posts = i.fake.requests.filter((r) => r.method === "POST").length;
    const again = await runSeed({ client: i.client, admin: i.admin, world, dryRun: false, log: i.log });
    expect(again.tables.every((t) => t.created === 0 && t.existing === t.wanted)).toBe(true);
    expect(i.fake.requests.filter((r) => r.method === "POST")).toHaveLength(posts);
    for (const t of Object.keys(COUNTS)) expect(i.fake.adminRows(t), t).toEqual(before[t]);

    expect(i.fake.adminRemove("incident", (r) => ["INC0010007", "INC0010150"].includes(r.number!))).toBe(2);
    expect(i.fake.adminRemove("sys_user_grmember", (r) => r.user === sysIdFor("sys_user", "alice.okafor"))).toBe(1);
    const third = await runSeed({ client: i.client, admin: i.admin, world, dryRun: false, log: i.log });
    expect(Object.fromEntries(third.tables.filter((t) => t.created > 0).map((t) => [t.table, t.created]))).toEqual({ incident: 2, sys_user_grmember: 1 });
    expect(i.fake.requests.filter((r) => r.method === "POST")).toHaveLength(posts + 3);
  });

  it("uses a role that already exists on the instance, under the sys_id it already has", async () => {
    const i = await instance();
    await i.client.create(i.admin, "sys_user_role", { name: "itil", sys_id: "a".repeat(32) } as Record<string, string>);
    const pre = i.fake.adminRows("sys_user_role")[0]!.sys_id!;
    await runSeed({ client: i.client, admin: i.admin, world, dryRun: false, log: i.log });
    expect(i.fake.adminRows("sys_user_role")).toHaveLength(4);
    const grants = i.fake.adminRows("sys_user_has_role").filter((r) => r.user === sysIdFor("sys_user", "alice.okafor"));
    expect(grants.map((g) => g.role)).toEqual([pre]);
  });

  it("the command line: exit codes, a refusal of a world readable token file, and the dry run", async () => {
    const i = await instance();
    const out: string[] = [];
    const say = (l: string) => { out.push(l); };
    const token = join(i.tokenDir, "admin.token");
    expect(await seedMain(["--help"], {}, say)).toBe(0);
    expect(await seedMain([], {}, say)).toBe(2);
    expect(await seedMain(["--instance", i.fake.url, "--admin-token-file", token, "--bogus"], {}, say)).toBe(2);
    expect(await seedMain(["--instance", i.fake.url, "--admin-token-file", token, "--incidents", "many"], {}, say)).toBe(2);
    expect(await seedMain(["--instance", i.fake.url, "--admin-token-file", token, "--dry-run"], {}, say)).toBe(2);
    expect(out.join("\n")).toMatch(/http/);
    chmodSync(token, 0o644);
    expect(await seedMain(["--instance", i.fake.url, "--admin-token-file", token, "--allow-http"], {}, say)).toBe(2);
    expect(out.at(-1)).toMatch(/accessible to other users/);
    expect(out.join("\n")).not.toContain(i.adminToken);
    chmodSync(token, 0o600);
    expect(await seedMain(["--dry-run", "--allow-http"], { SERVICENOW_INSTANCE_URL: i.fake.url, SERVICENOW_ADMIN_TOKEN_FILE: token }, say)).toBe(0);
    expect(i.fake.adminRows("incident")).toHaveLength(0);
    expect(await seedMain(["--instance", i.fake.url, "--admin-token-file", token, "--allow-http", "--incidents", "70", "--seed", "3"], {}, say)).toBe(0);
    expect(i.fake.adminRows("incident")).toHaveLength(70);
    expect(await seedMain(["--instance", i.fake.url, "--admin-token-file", token, "--allow-http", "--incidents", "70", "--seed", "3"], {}, say)).toBe(0);
    expect(out.at(-1)).toBe("Finished: 0 rows created.");
    i.fake.revokeToken(i.adminToken);
    expect(await seedMain(["--instance", i.fake.url, "--admin-token-file", token, "--allow-http"], {}, say)).toBe(1);
    expect(out.at(-1)).toMatch(/Seeding stopped/);
  });

  it("runs as a real script with npm's runner: --help, and a dry run against the fake", async () => {
    const i = await instance();
    const script = fileURLToPath(new URL("../scripts/seed-servicenow.ts", import.meta.url));
    const help = await run([script, "--help"]);
    expect(help.stdout).toMatch(/Usage: seed-servicenow/);
    const dry = await run([script, "--instance", i.fake.url, "--admin-token-file", join(i.tokenDir, "admin.token"), "--allow-http", "--dry-run"]);
    expect(dry.stdout).toMatch(/Dry run finished: 363 rows would be created\./);
    expect(i.fake.adminRows("incident")).toHaveLength(0);
  });
});

/** Seeds an instance, then builds the arguments for a check. */
async function seeded(data = world.data): Promise<{ i: Instance; run: CheckRun }> {
  const i = await instance(data);
  await runSeed({ client: i.client, admin: i.admin, world, dryRun: false, log: () => undefined });
  return { i, run: { client: i.client, admin: i.admin, people: i.people, world, gatewayUser: SERVICE_USER, log: i.log } };
}

describe("check-instance", () => {
  it("passes on a correctly seeded instance, having compared a real number of reads for each person", async () => {
    const { i, run: r } = await seeded();
    const report = await runCheck(r);
    expect(report.fixes).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.reads).toBeGreaterThan(400);
    expect(i.lines.at(-1)).toMatch(/^All checks passed \(\d+ reads compared\)\.$/);
    expect(formatFixes(report.fixes)).toBe("No fixes needed.");
    // Everyone was read as themselves: six different tokens plus the administrator's.
    expect(new Set(i.fake.requests.map((q) => q.authorization)).size).toBe(7);
  });

  it("reports roles and groups that are wrong, and an administrator gateway account", async () => {
    const { i, run: r } = await seeded();
    const id = (u: string) => sysIdFor("sys_user", u);
    await i.client.create(i.admin, "sys_user_has_role", { user: id(SERVICE_USER), role: (await i.client.create(i.admin, "sys_user_role", { name: "admin" })).record.sys_id! });
    await i.client.create(i.admin, "sys_user_has_role", { user: id("hana.petrova"), role: sysIdFor("sys_user_role", "itil") });
    i.fake.adminRemove("sys_user_has_role", (q) => q.user === id("tomas.brandt"));
    i.fake.adminRemove("sys_user_grmember", (q) => q.user === id("alice.okafor"));
    const report = await runCheck(r);
    const table = report.fixes.map((f) => `${f.who}|${f.check}|${f.found}`);
    expect(report.ok).toBe(false);
    expect(table).toContain(`${SERVICE_USER}|gateway account is not an admin|holds admin`);
    expect(table).toContain("hana.petrova|roles|has extra itil");
    expect(table).toContain("tomas.brandt|roles|missing contractor");
    expect(table).toContain("alice.okafor|groups|missing service-desk-alpha");
    const text = formatFixes(report.fixes);
    expect(text.split("\n")[0]).toMatch(/^Who\s+Check\s+Found\s+Fix$/);
    expect(text).toMatch(/Remove admin from svc\.agent-gateway/);
    expect(text).toMatch(/Grant contractor to tomas\.brandt/);
  });

  it("reports a gateway account that is missing or cannot use the API", async () => {
    const { i, run: r } = await seeded();
    i.fake.adminRemove("sys_user_has_role", (q) => q.user === sysIdFor("sys_user", SERVICE_USER));
    expect((await runCheck(r)).fixes.map((f) => f.check)).toContain("gateway account can use the API");
    const gone = await runCheck({ ...r, gatewayUser: "svc.nobody" });
    expect(gone.fixes.some((f) => f.who === "svc.nobody" && f.check === "gateway account")).toBe(true);
  });

  it("reports what people see that they should not, what they cannot see, and records that differ", async () => {
    // The instance behaves differently from the world: Hana was made IT staff, Tomas lost the contractor role, one ticket was edited.
    const bent = structuredClone(world.data);
    bent.roles.push({ user_name: "hana.petrova", role: "itil" });
    bent.roles = bent.roles.filter((q) => q.user_name !== "tomas.brandt");
    const { i, run: r } = await seeded(bent);
    i.mock.rawModify("incident", "INC0010001", { short_description: "Edited by someone else", state: "3" });
    const report = await runCheck(r);
    const by = (who: string, check: string) => report.fixes.find((f) => f.who === who && f.check === check);
    expect(by("hana.petrova", "incident: sees too much")?.found).toMatch(/can see INC/);
    expect(by("hana.petrova", "incident: sees too much")?.fix).toMatch(/Tighten read access/);
    expect(by("tomas.brandt", "incident: sees too little") ?? by("tomas.brandt", "incident: sees too much")).toBeDefined();
    expect(by("alice.okafor", "incident INC0010001: fields")?.found).toMatch(/short_description is "Edited by someone else", expected "Laptop will not boot after the update"; state is "3", expected "2"/);
    expect(by("hana.petrova", "incident: sees too much")).toBeDefined();
    expect(report.ok).toBe(false);
  });

  it("reports contact details shown to a contractor, and a read of a hidden record that succeeds", async () => {
    const { i, run: r } = await seeded();
    const leaky: ServiceNowClient = {
      query: async (who, table, spec) => {
        const rows = await i.client.query(who, table, spec);
        return who.subject === "tomas.brandt" && table === "incident" ? rows.map((x) => ({ ...x, caller_phone: "+1 555 0000" })) : rows;
      },
      get: async (who, table, id) => {
        if (who.subject === PEOPLE.alice && id === "INC0010005") return { number: id, short_description: "Suspected phishing link clicked" };
        return i.client.get(who, table, id);
      },
      create: (who, table, fields, opts) => i.client.create(who, table, fields, opts),
      update: (who, table, id, fields, opts) => i.client.update(who, table, id, fields, opts),
      findWriteByCorrelation: (who, c) => i.client.findWriteByCorrelation(who, c),
    };
    const report = await runCheck({ ...r, client: leaky });
    expect(report.fixes.find((f) => f.who === "tomas.brandt" && f.check === "incident: contact fields")?.fix).toMatch(/Hide caller_phone and caller_email/);
    expect(report.fixes.find((f) => f.who === "alice.okafor" && f.check === "incident INC0010005: must be hidden")?.found).toBe("the read succeeded");
  });

  it("the command line prints the table and exits 0 or 1, and refuses missing or unsafe credentials with 2", async () => {
    const { i } = await seeded();
    const out: string[] = [];
    const say = (l: string) => { out.push(l); };
    const args = ["--instance", i.fake.url, "--admin-token-file", join(i.tokenDir, "admin.token"), "--people-token-dir", i.tokenDir, "--allow-http", "--sample", "10"];
    expect(await checkMain(["--help"], {}, say)).toBe(0);
    expect(await checkMain(args, {}, say)).toBe(0);
    expect(out.at(-1)).toBe("No fixes needed.");
    await i.client.create(i.admin, "sys_user_has_role", { user: sysIdFor("sys_user", "hana.petrova"), role: sysIdFor("sys_user_role", "itil") });
    expect(await checkMain(args, {}, say)).toBe(1);
    expect(out.join("\n")).toMatch(/hana\.petrova\s+roles\s+has extra itil/);
    chmodSync(join(i.tokenDir, "ben.lindqvist.token"), 0o666);
    expect(await checkMain(args, {}, say)).toBe(2);
    expect(out.at(-1)).toMatch(/token file for ben\.lindqvist.*accessible to other users/);
    rmSync(join(i.tokenDir, "carla.mendes.token"));
    chmodSync(join(i.tokenDir, "ben.lindqvist.token"), 0o600);
    expect(await checkMain(args, {}, say)).toBe(2);
    expect(await checkMain(["--instance", i.fake.url, "--admin-token-file", join(i.tokenDir, "admin.token")], {}, say)).toBe(2);
    expect(out.join("\n")).not.toContain(i.adminToken);
  });

  it("runs as a real script and says so when the instance cannot be reached", async () => {
    const i = await instance();
    const script = fileURLToPath(new URL("../scripts/check-instance.ts", import.meta.url));
    const help = await run([script, "--help"]);
    expect(help.stdout).toMatch(/Usage: check-instance/);
    await i.fake.close();
    cleanups.length = 0;
    cleanups.push(() => rmSync(i.tokenDir, { recursive: true, force: true }));
    const failed = await run([script, "--instance", i.fake.url, "--admin-token-file", join(i.tokenDir, "admin.token"), "--people-token-dir", i.tokenDir, "--allow-http"]).catch((e: { code: number; stdout: string }) => e);
    expect((failed as { code: number }).code).toBe(1);
    expect((failed as { stdout: string }).stdout).toMatch(/The instance could not be checked/);
  });
});

describe("the seed world and the instance agree on what is secret", () => {
  it("the notes name every rule the mock enforces, and nobody in the test world can read them on the fake", async () => {
    const w: SeedWorld = world;
    const titles = w.aclNotes.map((n) => n.short_description);
    expect(titles).toEqual(expect.arrayContaining(["ACL note: incident read", "ACL note: incident write", "ACL note: knowledge read", "ACL note: change request read", "ACL note: gateway account"]));
    const i = await instance();
    for (const p of Object.values(PEOPLE)) {
      const seen = i.mock.directView(p, "kb_knowledge").map((r) => r.number);
      expect(seen.some((n) => n!.startsWith("KB9"))).toBe(false);
    }
  });
});

describe("check-instance: the write check", () => {
  it("passes when the instance's write check agrees with each person's write access", async () => {
    const { i, run: r } = await seeded();
    const client = new RestServiceNowClient({ baseUrl: i.fake.url, allowInsecureHttp: true, writeCheckPath: WRITE_CHECK_PATH });
    const report = await runCheck({ ...r, client });
    expect(report.fixes).toEqual([]);
    expect(i.fake.requests.some((q) => q.path === WRITE_CHECK_PATH)).toBe(true);
  });

  it("reports a write check that allows changes the person may not make", async () => {
    const { i, run: r } = await seeded();
    const client = new RestServiceNowClient({ baseUrl: i.fake.url, allowInsecureHttp: true, writeCheckPath: WRITE_CHECK_PATH });
    i.fake.addFault({ when: (q) => q.path === WRITE_CHECK_PATH, respond: { status: 200, body: { result: { allowed: true } } }, times: 1000 });
    const fixes = (await runCheck({ ...r, client })).fixes;
    expect(fixes.some((f) => f.who === "tomas.brandt" && f.found === "allowed a change the person may not make")).toBe(true);
  });

  it("notes when no write check is set, without failing the check", async () => {
    const { i, run: r } = await seeded();
    const report = await runCheck(r);
    expect(report.ok).toBe(true);
    expect(i.lines.some((l) => /SERVICENOW_WRITE_CHECK_PATH is not set/.test(l))).toBe(true);
  });
});
