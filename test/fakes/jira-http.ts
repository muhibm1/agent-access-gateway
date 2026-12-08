/**
 * An in-memory stand-in for the slice of the Jira Cloud REST API v3 the gateway uses, served through a fetch function.
 * It keeps Jira's own permission model in small: each person may browse some projects and change issues in some of
 * them, and an issue a person may not browse answers 404, as Jira does. It is the outside truth the tests check.
 */

export const JIRA_SITE = "https://fake-site.atlassian.test";

export interface FakeJiraUser {
  email: string;
  apiToken: string;
  accountId: string;
  displayName: string;
  /** Projects whose issues the person may see. */
  browse: string[];
  /** Projects where the person may edit, comment on and move issues. */
  change: string[];
}

export interface FakeIssue {
  id: string;
  key: string;
  project: string;
  summary: string;
  description: string;
  status: "To Do" | "In Progress" | "Done";
  priority: string;
  assignee: string | null;
  reporter: string;
  labels: string[];
  updated: number;
  comments: Array<{ author: string; body: string }>;
  properties: Record<string, unknown>;
}

const CATEGORY = { "To Do": "new", "In Progress": "indeterminate", "Done": "done" } as const;
const TRANSITIONS = [{ id: "11", to: "To Do" }, { id: "21", to: "In Progress" }, { id: "31", to: "Done" }] as const;

/** One write the fake accepted, in order: the history the audit log is matched against. */
export interface FakeJiraWrite {
  seq: number;
  by: string;
  key: string;
  kind: "create" | "edit" | "transition";
}

export class FakeJira {
  readonly issues = new Map<string, FakeIssue>();
  readonly history: FakeJiraWrite[] = [];
  /** Every Authorization header value seen, so a test can check no shared account was ever used. */
  readonly authSeen = new Set<string>();
  /** When set, the next write is applied and then its reply is lost, as on a dropped connection. */
  loseNextWriteReply = false;
  /** Statuses that exist but that the workflow offers no transition into, as on a real site seen 2026-12-08. */
  readonly unreachable = new Set<string>();
  private nextId = 10000;
  private nextNum = new Map<string, number>();
  private tick = Date.parse("2026-12-01T10:00:00.000Z");

  constructor(readonly users: FakeJiraUser[]) {}

  /** Adds an issue directly, as if someone made it in Jira's own screens. */
  seed(project: string, summary: string, opts: Partial<FakeIssue> = {}): FakeIssue {
    const n = (this.nextNum.get(project) ?? 0) + 1;
    this.nextNum.set(project, n);
    const issue: FakeIssue = {
      id: String(this.nextId++), key: `${project}-${n}`, project, summary, description: "", status: "To Do", priority: "Medium",
      assignee: null, reporter: this.users[0]!.accountId, labels: [], updated: this.bump(), comments: [], properties: {}, ...opts,
    };
    this.issues.set(issue.key, issue);
    return issue;
  }

  /** Changes an issue outside the gateway, moving its updated time, as a person editing in Jira would. */
  touch(key: string, summary: string): void {
    const i = this.issues.get(key)!;
    i.summary = summary;
    i.updated = this.bump();
  }

  /** The fetch function the client is given. */
  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== JIRA_SITE) return json(404, {});
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    this.authSeen.add(auth);
    const user = this.userOf(auth);
    if (!user) return json(401, { errorMessages: ["unauthorized"] });
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    const path = url.pathname;
    let m: RegExpMatchArray | null;

    if (method === "POST" && path === "/rest/api/3/search/jql") return json(200, { issues: this.search(user, String(body.jql ?? "")).slice(0, Number(body.maxResults ?? 50)).map((i) => this.view(i)) });
    if (method === "POST" && path === "/rest/api/3/issue") return this.create(user, body);
    if (method === "GET" && path === "/rest/api/3/mypermissions") {
      const issue = this.visible(user, url.searchParams.get("issueKey") ?? "");
      if (!issue) return json(404, {});
      const can = user.change.includes(issue.project);
      const perms: Record<string, { havePermission: boolean }> = {};
      for (const p of (url.searchParams.get("permissions") ?? "").split(",")) perms[p] = { havePermission: can };
      return json(200, { permissions: perms });
    }
    if ((m = path.match(/^\/rest\/api\/3\/issue\/([^/]+)\/properties$/)) && method === "GET") {
      const issue = this.visible(user, m[1]!);
      if (!issue) return json(404, {});
      return json(200, { keys: Object.keys(issue.properties).map((key) => ({ key })) });
    }
    if ((m = path.match(/^\/rest\/api\/3\/issue\/([^/]+)\/properties\/([^/]+)$/)) && method === "GET") {
      const issue = this.visible(user, m[1]!);
      if (!issue || !(m[2]! in issue.properties)) return json(404, {});
      return json(200, { key: m[2], value: issue.properties[m[2]!] });
    }
    if ((m = path.match(/^\/rest\/api\/3\/issue\/([^/]+)\/transitions$/))) {
      const issue = this.visible(user, m[1]!);
      if (!issue) return json(404, {});
      if (method === "GET") return json(200, { transitions: user.change.includes(issue.project) ? TRANSITIONS.filter((t) => t.to !== issue.status && !this.unreachable.has(t.to)).map((t) => ({ id: t.id, to: { name: t.to } })) : [] });
      if (method === "POST") {
        if (!user.change.includes(issue.project)) return json(403, {});
        const t = TRANSITIONS.find((x) => x.id === (body.transition as { id?: string } | undefined)?.id);
        if (!t || t.to === issue.status) return json(400, {});
        issue.status = t.to;
        this.applyExtras(user, issue, body);
        return this.wrote(user, issue, "transition", 204, undefined);
      }
    }
    if ((m = path.match(/^\/rest\/api\/3\/issue\/([^/]+)$/))) {
      const issue = this.visible(user, m[1]!);
      if (!issue) return json(404, {});
      if (method === "GET") return json(200, this.view(issue));
      if (method === "PUT") {
        if (!user.change.includes(issue.project)) return json(403, {});
        const f = (body.fields ?? {}) as Record<string, unknown>;
        if (typeof f.summary === "string") issue.summary = f.summary;
        if (f.priority) issue.priority = (f.priority as { name: string }).name;
        this.applyExtras(user, issue, body);
        return this.wrote(user, issue, "edit", 204, undefined);
      }
    }
    return json(404, {});
  };

  private create(user: FakeJiraUser, body: Record<string, unknown>): Response {
    const f = (body.fields ?? {}) as Record<string, unknown>;
    const project = (f.project as { key?: string } | undefined)?.key ?? "";
    if (!user.change.includes(project)) return json(403, {});
    const issue = this.seed(project, String(f.summary ?? ""), {
      reporter: user.accountId, labels: Array.isArray(f.labels) ? f.labels as string[] : [],
      priority: (f.priority as { name?: string } | undefined)?.name ?? "Medium", description: f.description ? textOf(f.description) : "",
    });
    return this.wrote(user, issue, "create", 201, { id: issue.id, key: issue.key });
  }

  /** Applies a comment and entity properties carried in the same request as the change. */
  private applyExtras(user: FakeJiraUser, issue: FakeIssue, body: Record<string, unknown>): void {
    const comments = ((body.update as { comment?: Array<{ add?: { body?: unknown } }> } | undefined)?.comment ?? []);
    for (const c of comments) if (c.add) issue.comments.push({ author: user.accountId, body: textOf(c.add.body) });
    for (const p of (body.properties as Array<{ key: string; value: unknown }> | undefined) ?? []) issue.properties[p.key] = p.value;
    issue.updated = this.bump();
  }

  private wrote(user: FakeJiraUser, issue: FakeIssue, kind: FakeJiraWrite["kind"], status: number, reply: unknown): Response {
    this.history.push({ seq: this.history.length + 1, by: user.accountId, key: issue.key, kind });
    if (this.loseNextWriteReply) { this.loseNextWriteReply = false; throw new TypeError("fetch failed: connection reset"); }
    return status === 204 ? new Response(null, { status }) : json(status, reply);
  }

  private search(user: FakeJiraUser, jql: string): FakeIssue[] {
    let rows = [...this.issues.values()].filter((i) => user.browse.includes(i.project));
    const where = jql.split(" ORDER BY ")[0]!;
    for (const term of where.split(" AND ")) {
      let m: RegExpMatchArray | null;
      if ((m = term.match(/^project = "(.+)"$/))) rows = rows.filter((i) => i.project === m![1]);
      else if (term === "statusCategory != Done") rows = rows.filter((i) => i.status !== "Done");
      else if (term === "statusCategory = Done") rows = rows.filter((i) => i.status === "Done");
      else if (term === "assignee = currentUser()") rows = rows.filter((i) => i.assignee === user.accountId);
      else if (term === "reporter = currentUser()") rows = rows.filter((i) => i.reporter === user.accountId);
      else if ((m = term.match(/^labels = "(.+)"$/))) rows = rows.filter((i) => i.labels.includes(m![1]!));
      else if ((m = term.match(/^text ~ "(.+)"$/))) { const q = m[1]!.toLowerCase(); rows = rows.filter((i) => `${i.summary} ${i.description}`.toLowerCase().includes(q)); }
      else if (term !== "updated >= -365d") throw new Error(`fake Jira does not understand JQL: ${term}`);
    }
    return rows.sort((a, b) => b.updated - a.updated);
  }

  private visible(user: FakeJiraUser, keyOrId: string): FakeIssue | undefined {
    const issue = this.issues.get(keyOrId) ?? [...this.issues.values()].find((i) => i.id === keyOrId);
    return issue && user.browse.includes(issue.project) ? issue : undefined;
  }

  private view(i: FakeIssue): unknown {
    const name = (id: string | null) => (id ? { accountId: id, displayName: this.users.find((u) => u.accountId === id)?.displayName ?? id } : null);
    return {
      id: i.id, key: i.key,
      fields: {
        summary: i.summary, status: { name: i.status, statusCategory: { key: CATEGORY[i.status] } }, priority: { name: i.priority },
        assignee: name(i.assignee), reporter: name(i.reporter), project: { key: i.project }, issuetype: { name: "Task" }, labels: i.labels,
        comment: { comments: i.comments.map((c) => ({ author: { accountId: c.author }, body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: c.body }] }] } })) },
        updated: new Date(i.updated).toISOString(), description: i.description ? { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: i.description }] }] } : null,
      },
    };
  }

  private userOf(auth: string): FakeJiraUser | undefined {
    if (!auth.startsWith("Basic ")) return undefined;
    const [email, token] = Buffer.from(auth.slice(6), "base64").toString("utf8").split(":");
    return this.users.find((u) => u.email === email && u.apiToken === token);
  }

  private bump(): number {
    this.tick += 1000;
    return this.tick;
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function textOf(adf: unknown): string {
  if (!adf || typeof adf !== "object") return "";
  const n = adf as { text?: unknown; content?: unknown };
  if (typeof n.text === "string") return n.text;
  return Array.isArray(n.content) ? n.content.map(textOf).join("") : "";
}
