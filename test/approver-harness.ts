import { ApproverHttp, type ApproverHttpConfig, createApprover } from "../src/approver/server.js";
import { FakeOidcProvider, type FakeOidcOptions } from "./fakes/oidc-provider.js";
import { GROUPS, type Harness, type HarnessOptions, startHarness } from "./helpers.js";

export const APPROVER_CLIENT = { clientId: "approval-page", clientSecret: "approval-page-secret" };

/** A reply as the test browser saw it. */
export interface Page {
  status: number;
  url: string;
  headers: Headers;
  text: string;
}

/**
 * A minimal browser: a cookie jar per origin (honouring Max-Age=0 as removal), manual redirects, and a meta refresh
 * followed like a browser would. It never runs script, which the approval page has none of anyway.
 */
export class Browser {
  readonly jar = new Map<string, Map<string, string>>();
  /** Every Set-Cookie header seen, in order. */
  readonly setCookies: string[] = [];

  /** Sends one request with this browser's cookies for the origin, and stores any cookies set. Never follows redirects. */
  async request(url: string, init: { method?: string; form?: Record<string, string>; headers?: Record<string, string> } = {}): Promise<Page> {
    const u = new URL(url);
    const headers: Record<string, string> = { ...init.headers };
    const cookies = this.jar.get(u.origin);
    if (cookies && cookies.size && headers.Cookie === undefined) headers.Cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    let body: string | undefined;
    if (init.form) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(init.form).toString();
    }
    const r = await fetch(url, { method: init.method ?? (init.form ? "POST" : "GET"), headers, redirect: "manual", ...(body !== undefined ? { body } : {}) });
    for (const c of r.headers.getSetCookie()) this.store(u.origin, c);
    return { status: r.status, url, headers: r.headers, text: await r.text() };
  }

  /** Opens a URL and follows redirects and meta refreshes, as a browser would, until a page stays put. */
  async go(url: string, init: { method?: string; form?: Record<string, string>; headers?: Record<string, string> } = {}): Promise<Page> {
    let page = await this.request(url, init);
    for (let hops = 0; hops < 10; hops++) {
      const loc = page.status >= 300 && page.status < 400 ? page.headers.get("location") : metaRefresh(page.text);
      if (!loc) return page;
      page = await this.request(new URL(loc, page.url).toString());
    }
    throw new Error("too many redirects");
  }

  /** The value of a cookie for an origin. */
  cookie(origin: string, name: string): string | undefined {
    return this.jar.get(new URL(origin).origin)?.get(name);
  }

  private store(origin: string, header: string): void {
    const [pair, ...attrs] = header.split(";").map((s) => s.trim());
    const eq = pair!.indexOf("=");
    const name = pair!.slice(0, eq);
    const value = pair!.slice(eq + 1);
    this.setCookies.push(header);
    const jar = this.jar.get(origin) ?? new Map<string, string>();
    this.jar.set(origin, jar);
    if (attrs.some((a) => /^max-age=0$/i.test(a)) || value === "") jar.delete(name);
    else jar.set(name, value);
  }
}

/** Reads the target of a meta refresh, if the page has one. */
function metaRefresh(html: string): string | undefined {
  const m = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(html);
  return m ? m[1]!.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n))) : undefined;
}

/** Pulls the CSRF token out of a signed-in page. */
export function csrfOf(html: string): string {
  const m = /name="csrf" value="([^"]+)"/.exec(html);
  if (!m) throw new Error("no CSRF token on the page");
  return m[1]!;
}

/** Pulls the proposal hash out of a proposal page. */
export function hashOf(html: string): string {
  const m = /name="hash" value="([0-9a-f]{64})"/.exec(html);
  if (!m) throw new Error("no proposal hash on the page");
  return m[1]!;
}

export interface ApproverHarness {
  h: Harness;
  idp: FakeOidcProvider;
  page: ApproverHttp;
  /** The approval page's base URL. */
  url: string;
  /** Signs a person in through the provider in a new browser (or the one given) and returns the browser and the page it lands on. */
  signIn(person: string, browser?: Browser, path?: string): Promise<{ browser: Browser; landed: Page }>;
  /** The session cookie value a browser holds for the approval page. */
  sessionOf(browser: Browser): string | undefined;
  close(): Promise<void>;
}

/** Starts a gateway (mock backend), a fake identity provider and the approval page wired to them. */
export async function startApprover(opts: { harness?: HarnessOptions; page?: Partial<Omit<ApproverHttpConfig, "oidc">>; idp?: Pick<FakeOidcOptions, "accessToken"> } = {}): Promise<ApproverHarness> {
  const h = await startHarness({ backend: "mock", ...opts.harness });
  const idp = await FakeOidcProvider.start({ clock: h.clock, ...APPROVER_CLIENT, groups: GROUPS, ...opts.idp });
  const page = createApprover(h.gateway, {
    oidc: { issuer: idp.issuer, ...APPROVER_CLIENT, authorizationEndpoint: idp.authorizationEndpoint, tokenEndpoint: idp.tokenEndpoint, userinfoEndpoint: idp.userinfoEndpoint, keys: idp.keys },
    secureCookies: false,
    ...opts.page,
  });
  const { url } = await page.listen(0);
  idp.redirectUris.add(`${url}/callback`);
  return {
    h, idp, page, url,
    async signIn(person, browser = new Browser(), path = "/proposals") {
      idp.user = person;
      const landed = await browser.go(`${url}${path}`);
      return { browser, landed };
    },
    sessionOf: (b) => b.cookie(url, "aag_approver"),
    async close() {
      await page.close();
      await idp.close();
      await h.close();
    },
  };
}
