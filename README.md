# Agent Access Gateway

## What this is, in plain words

Companies are starting to let AI assistants (called "agents" here) do small jobs for their staff, such as looking up an IT support ticket or adding a note to it. The risk is that an agent often connects with one shared, powerful login. If that happens, the agent can see and change things the person it is helping was never allowed to touch, and nobody can tell afterwards who really asked for what.

This project is a gatekeeper that sits between an agent and the company's ticketing system (ServiceNow). It does five simple things:

1. **It checks who is asking.** Every request carries a signed digital pass for a real, named person. The gatekeeper checks the pass and refuses anything forged, expired or meant for somebody else.
2. **It acts as that person, never as a shared account.** ServiceNow sees the person's own name, so the person's own permissions apply. If Alice may not read a confidential ticket, an agent working for Alice cannot read it either.
3. **It follows a written rulebook.** Some things are allowed, some need a second named person to approve first, and everything else is refused. Anything not written down is refused.
4. **It slows runaway behaviour.** There are limits on how fast one person, one agent or one tool can go, and a daily cap on changes.
5. **It keeps a tamper-evident diary.** Every decision, including every refusal and every failed sign-in, is written to a log in which each line is locked to the one before it. If anyone edits or deletes a line, a check shows it.

If the diary cannot be written, the action does not happen.

### Important: everything here is still pretend

Everything runs against a **mock** (a stand-in) of ServiceNow, or against a **fake** that speaks ServiceNow's web interface, filled with **invented people and invented tickets**. No real company data, no real ServiceNow and no real sign-in server is involved. **Nothing in milestones 2 and 3 has been run against a real ServiceNow instance or a real identity provider.** The code for those connections exists and is tested only against fakes written in this repository, so every assumption about how the real systems behave is still untested. These parts do not exist yet:

* the company sign-in server that issues the passes (the tests make their own passes with a locally created key, and the approval page's tests sign in against a fake provider),
* a database for the counters and the pending approvals (today they live in memory), which is also why the approval page cannot yet run as a process of its own (see Milestone 3).

## Milestone 2: what it adds

Milestone 2 is the part of the real connection that can be built and tested without a real ServiceNow or a real sign-in server.

| Part | Where | What it does |
| --- | --- | --- |
| Real ServiceNow client | `src/servicenow/rest.ts` | Talks to ServiceNow's Table API (`GET`, `POST`, `PATCH` on `/api/now/table/{table}`) with `sysparm_query`, `sysparm_fields`, `sysparm_limit`, `sysparm_offset` and `sysparm_display_value=false`. Each call is made with **that person's own bearer token**, never the gateway's inbound token. Every call has a timeout, writes are never retried, a `429` is honoured (the person's calls are refused until the `Retry-After` wait is over), a redirect is never followed, and `401`, `403` and `404` become typed errors that do not echo the response body. |
| HTTP fake ServiceNow | `test/fakes/servicenow-http.ts` | Serves the Table API shape on a local port, backed by the mock: the bearer token picks the acting person and the mock's own access rules decide the answer. The seven guarantee tests run a second time through the real client against it (see below). It also has an administrator mode with its own store, used by the seed and check scripts. |
| Identity broker | `src/identity/` | Turns a signed-in person into a ServiceNow credential, in one of two ways (below). |
| Seed script | `scripts/seed-servicenow.ts`, `src/ops/` | Builds the test world on an instance through the administrator's Table API, and does nothing for what already exists. `--dry-run` prints the plan. |
| Go-live check | `scripts/check-instance.ts`, `src/ops/` | Checks an instance before the gateway is pointed at it and prints a table of fixes. |
| Configuration loader | `src/config.ts`, `src/secretfile.ts` | One typed loader. Plain settings come from the environment; secrets come only from files. |

### How the correlation id travels

The gateway makes up a correlation id for every write (it also appears in the audit log). The REST client sends it in the standard `correlation_id` field of the record being written, in the same request body as the change. The mock stores the id in that same field of the incident row and in its history entry, so the two clients agree. To find a write whose reply was lost, the client asks for the record with that `correlation_id` (as the person who made the write). If a later write to the same record replaced the id, the earlier write cannot be found this way, and the approval's version check then voids the retry rather than writing twice.

ServiceNow has no global counter of writes, so the position of a write in the history (`historySeq`) is `null` against a real instance, and the correlation id is what joins an audit line to the instance's own history. The client can read a position from a history table when one is named in its options. The HTTP fake serves such a table (`sys_audit`, listing each person's own writes), which is how the guarantee that audit and history agree is checked a second time.

### The two ways to act as a person

Both live in `src/identity/` behind the `DownstreamIdentityProvider` interface.

* **Token exchange (RFC 8693)**, `TokenExchangeProvider`. The person's inbound token is sent to the identity provider's token endpoint as the `subject_token`, asking for a token for the ServiceNow resource (`audience`). The result is kept per person until 30 seconds before it expires, and is never given to anyone else: a reply that names a different person is refused. **The inbound token goes only to that token endpoint and never to ServiceNow.** `test/identity.test.ts` checks this by recording every outbound request of a whole run.
* **Linked accounts**, `LinkedAccountProvider`. Each person links their own ServiceNow account once. The gateway keeps that person's refresh token in a file, encrypted with AES-256-GCM under a 32 byte key read from another file (the person's id is bound into each entry, so a copied entry does not decrypt). It trades the refresh token for a short lived access token at the configured token endpoint, stores a rotated refresh token before using the new access token, refreshes a person once even when calls arrive together, and can **revoke** a link: the local copy goes first, then the identity provider is told.

#### How the inbound token reaches token exchange

The verified inbound token is taken off the request first, then held only inside a closure in the request's async context, bound to the person it was verified for. It is not a property of any object, so it cannot be logged, audited, serialised or passed in tool arguments, and it is gone when the request ends. Only the identity provider adapter can ask for it, and only for that same person.

**How an approved change applies.** The gateway never stores the inbound token. An apply runs as the requester using the exchanged ServiceNow token cached from the requester's own earlier calls (it lives until 30 seconds before it expires). If that has expired, or the identity provider is unavailable, the apply is refused with `requester_credential_needed`, nothing is written, and the proposal stays approved. It applies when the apply is tried again during or after the requester's next call. The approver's read check works the same way, in the approver's own request.

A credential keeps its token out of JSON, logs and `Object.keys`, so it cannot be printed by accident.

### The seed and check scripts

```
npm run seed-servicenow -- --instance https://TEST-INSTANCE.service-now.com --admin-token-file /run/secrets/admin.token --dry-run
npm run seed-servicenow -- --instance https://TEST-INSTANCE.service-now.com --admin-token-file /run/secrets/admin.token
npm run check-instance -- --instance https://TEST-INSTANCE.service-now.com --admin-token-file /run/secrets/admin.token --people-token-dir /run/secrets/people
```

The seed creates the six people (plus the gateway's integration account), groups, roles, notes on the access rules an administrator must configure by hand (stored as draft articles that nobody in the test world can read), about 300 incidents, knowledge articles and change requests, all invented and all generated from a seed (`--seed`, `--incidents`). Each row is looked up by its natural key first, so a second run creates nothing and a run after a deletion creates only what is missing. Use it only on a dedicated test instance: it reads whole tables to see what exists.

The check reads people, groups and roles as the administrator, then reads as each person with that person's own token (`<dir>/<user name>.token`). It compares what each person can list with what the mock's access rules say they should see, compares a sample of records field by field, tries a sample of records they must not see, checks that contractors get no contact fields, checks each person's roles and groups, and checks that the gateway's account holds `snc_platform_rest_api_access` and neither `admin` nor `security_admin`. It prints a table of fixes and exits 1 when there is anything to fix. Token files must not be accessible to other users.

### Configuration

`loadConfig()` reads plain settings from the environment and secrets only from files named by `*_FILE` settings. It refuses to start when a required setting is missing, a secret file is missing, empty or the wrong size, a secret file can be accessed by other users (any permission for "other"; group access is allowed because mounted secrets often need it), or a secret is given directly in the environment. It reports every problem together, naming settings and paths and never values. Settings: `GATEWAY_ISSUER`, `GATEWAY_RESOURCE`, `GATEWAY_JWKS_URL`, `GATEWAY_ALLOWED_APPS`, `GATEWAY_AUDIT_KEY_FILE`, optional `GATEWAY_AUDIT_FILE`, `GATEWAY_PUBLIC_URL`, `PORT`, `HOST`; `SERVICENOW_MODE` (`mock` by default, or `rest`); with `rest`: `SERVICENOW_INSTANCE_URL`, `SERVICENOW_IDENTITY` (`token-exchange` or `linked-account`), `IDP_TOKEN_ENDPOINT`, `IDP_CLIENT_ID`, `IDP_CLIENT_SECRET_FILE`, optionally `IDP_CLIENT_AUTH` (`basic` or `post`), `IDP_SCOPE`, `SERVICENOW_TIMEOUT_MS`, `SERVICENOW_WRITE_TIMEOUT_MS`, `SERVICENOW_HISTORY_TABLE`; token exchange also needs `SERVICENOW_AUDIENCE`; linked accounts also need `LINK_KEY_FILE`, `LINK_STORE_FILE` and optionally `IDP_REVOCATION_ENDPOINT`. Optionally `GATEWAY_DATABASE_URL` (a `postgres://` address with no password in it) and `GATEWAY_DATABASE_PASSWORD_FILE` put the shared state in Postgres (see Shared state in Postgres); `GATEWAY_DATABASE_PASSWORD` and `PGPASSWORD` in the environment are refused. Every address must be https.

## Milestone 3: the approval page

A change the rulebook marks `ask` now waits for a person to approve it on a web page. The page is in `src/approver/`.

**Its own process.** The page runs in its own process with its own entry point, `src/approver/main.ts` (`npm run start:approver`), listening on its own port (`APPROVER_PORT`, default 8788, bound to `APPROVER_HOST`), so it can be put behind a different network rule. It starts only the page. `src/main.ts` (`npm start`) starts only the MCP endpoint. The two share proposals, sessions, failed sign-in counts and the audit writer lock through the Postgres database named by `GATEWAY_DATABASE_URL`, and append to the same audit file, so `GATEWAY_AUDIT_FILE` must be on storage both processes reach. The page refuses to start without a database, because a page with its own memory would never see a proposal.

**Sign in.** Approvers sign in with the company identity provider through OpenID Connect: the authorization code flow with PKCE (S256), a random `state` and `nonce`, and a short-lived login cookie that ties the returning browser to the one that started the sign-in. The code is redeemed at the token endpoint with the PKCE verifier and the page's own client secret (HTTP basic). The ID token is checked with `jose` against the provider's published keys: issuer, audience exactly the page's own client id (`APPROVER_CLIENT_ID`), expiry, nonce, and an `auth_time` no older than the `max_age` the page asked for (it always asks, so the provider must send `auth_time`).

**Sessions.** The browser holds only a random id in a cookie that is `HttpOnly`, `SameSite=Strict` and `Secure` (with the `__Host-` prefix). The server keeps the session and stores it under the SHA-256 of the id. Sessions end after 15 minutes idle (`APPROVER_IDLE_SECONDS`), 8 hours after sign-in (`APPROVER_ABSOLUTE_SECONDS`), or on sign out. Every new sign-in gets a new id. After the provider sends the browser back, the page moves it on with a meta refresh rather than a redirect, because a Strict cookie set on a redirect that started on another site may not be sent.

**The two front doors keep apart.** The page refuses any request that carries an `Authorization` header, so an MCP access token is never accepted there. The MCP endpoint reads only bearer tokens made out to its own resource id, so the page's cookie, the cookie's value sent as a bearer token, and the approver's ID token are all refused there.

**What an approver sees.** The list shows only proposals that are pending, not expired, not the approver's own, for an approver who holds an approver group, and whose record the approver can read. The read is done downstream as the approver, through the same `DownstreamIdentity` the gateway uses, inside the approver's own request context; any failure hides the proposal. A proposal the approver may not see looks exactly like one that does not exist, on the list, on its own page and when posting to it. A proposal's page shows the requester, the agent application, the rule that asked, the rulebook version, the expiry, the proposal hash and the exact change as a field-by-field table of the record now (read as the approver) against the proposed value. Every value is escaped, so script tags, quotes that try to break out of an attribute and the untrusted-data markers show as plain text. The pages contain no script, load nothing from elsewhere (one stylesheet from the page itself), and are sent with a strict `Content-Security-Policy` (`default-src 'none'`, `form-action 'self'`, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and `Cache-Control: no-store`.

**Groups are re-checked on every page.** The list and each proposal page use the groups the identity provider confirmed most recently: at sign-in, or at a re-check. Once that answer is older than `APPROVER_GROUPS_RECHECK_SECONDS` (default 60), the page asks the userinfo endpoint again before showing anything, and keeps the answer on the session. Someone removed from the approver group stops seeing proposals at their next page after that; if the provider cannot answer, nothing is shown (401, `approver.view.groups_unverified`) and the approver is sent to sign in again. Approving always asks, whatever the window.

**Approve and reject.** Both are form posts only, with the session's CSRF token and the proposal hash shown on the page. A missing or wrong token is refused; a proposal that changed after the page was shown (its hash differs) is refused. Approving also needs a recent sign-in: if the provider's `auth_time` is older than `APPROVER_REAUTH_SECONDS` (default 600), the page asks the approver to sign in again, sending `max_age=0` and `prompt=login`, and then to approve again. At every approve the page also asks the provider's userinfo endpoint (`APPROVER_USERINFO_ENDPOINT`), with the access token the approver got at sign-in, for their groups now. The answer must name the same subject. If the approver no longer holds an approver group the approve is refused (403, `approver.approve.not_an_approver`); if the provider cannot answer, it is refused too (401, `approver.approve.groups_unverified`, with a link to sign in again). The approval is recorded with the fresh groups.

**Failed sign-ins are limited.** A bad callback (wrong state, failed code exchange, a bad ID token) and a request carrying a bearer token each count as a failed sign-in from that network address, with the same limiter and the same allowance as the MCP endpoint (10 per 60 seconds), counted separately from it. Within the allowance each failure is audited under its own rule; past it the address gets `429` with `Retry-After`, the first refusal is audited once (`approver.signin.rate_limited`) and the rest are summed up in one line when the window closes. With a database the counts are shared by every page process. An approval records the approver's subject, their `auth_time` and the SHA-256 of their session id on the proposal, and the audit line carries the `auth_time` and the first 24 characters of that hash.

**Approving does not write anything.** It records the decision. The change is written when the requester's agent asks for the same change again: the gateway finds the approved proposal and applies it in the requester's own request, exactly once. Further repeats get "already applied". This keeps the write acting as the requester, with the requester's own credential, which matters for token exchange.

**Audit.** Sign-in success and every sign-in failure (by reason), every view of a proposal, every approve and reject and every refusal of one, every failed CSRF check, refused bearer tokens, expired sessions and sign out each write an audit line. A view or a sign-in that cannot be audited is refused.

Settings: `APPROVER_OIDC_ISSUER`, `APPROVER_CLIENT_ID`, `APPROVER_CLIENT_SECRET_FILE`, `APPROVER_AUTHORIZATION_ENDPOINT`, `APPROVER_TOKEN_ENDPOINT`, `APPROVER_USERINFO_ENDPOINT`, `APPROVER_JWKS_URL`, `APPROVER_PUBLIC_URL` (the provider must have `<APPROVER_PUBLIC_URL>/callback` registered), optional `APPROVER_SCOPE` (default `openid`, must include it), `APPROVER_PORT`, `APPROVER_HOST`, `APPROVER_REAUTH_SECONDS`, `APPROVER_IDLE_SECONDS`, `APPROVER_ABSOLUTE_SECONDS`, plus every gateway setting including `GATEWAY_DATABASE_URL`, which the page requires. Every address must be https, and the client secret is read only from a private file.

## Shared state in Postgres

With `GATEWAY_DATABASE_URL` set, every process (any number of MCP processes and page processes) keeps its shared state in one Postgres database, through the same store interfaces the in-memory stores implement (`src/store/postgres.ts`). The unit tests still use the in-memory stores. Without the setting, the MCP process keeps everything in its own memory, as before, and the page cannot start.

* **Proposals.** Every status change is an `UPDATE ... WHERE status = <the status this process read>`, so of two processes only one can take a proposal out of a state: one approval, one rejection, one apply. Before writing, the applying process sets the status to `applying` with a lease (its own random id and an expiry, 120 seconds by default). Another process that finds a proposal being applied answers "in progress" until the lease runs out; after that it may take over, and it first looks downstream for the earlier write by the proposal's correlation id. A landed write is recorded as recovered and never written again.
* **Limits.** Token buckets and the daily change cap are rows locked for the length of one transaction, in key order, so simultaneous calls at different processes share one allowance.
* **Client request ids.** A request id is claimed with one `INSERT` before the write, under a lease (120 seconds by default; it must stay longer than the write timeout), so only one process runs it; a repeat gets the stored answer, or "in progress" while the lease runs. Every attempt's correlation id is kept with the claim. When a lease runs out without an outcome (the process stopped or hung), exactly one later attempt takes the claim over in a locked transaction and first looks downstream, as the person, for a write made under any earlier correlation id. If one landed, that write is recorded (`recovered_after_lost_reply`) and returned, and nothing is written again; only if none landed does the request run again. If the lookup itself fails, the attempt is refused (`idempotency.recovery_unavailable`).
* **Failed sign-in counts** for the MCP endpoint and the page, stored per listener under a short hash of the address.
* **Approval sessions.** Stored under the SHA-256 of the session id. The identity provider's access token is sealed with AES-256-GCM under a key derived (HKDF) from the session id itself, which only the browser holds, so the table alone does not give the token away. A signed-in approver keeps their session when the page process restarts.
* **Sign-ins in progress.** The `state`, `nonce` and PKCE verifier between `/login` and `/callback` are stored under the SHA-256 of the state value, sealed under a key derived from the state, expire after 10 minutes and are taken out with one `DELETE ... RETURNING`, so each works once, at whichever page process the browser returns to.
* **The audit log.** With a database, the `audit_log` table is the system of record. Each record is one row at its own sequence number, chained with HMAC exactly as before, appended under a transaction-scoped advisory lock after re-reading the newest row, so records from every process form one chain, also across restarts, and two writers can never store the same position. A trigger refuses `UPDATE`, `DELETE` and `TRUNCATE` on the table for everyone, including its owner, and the migrations grant the `aag_app` role only `SELECT` and `INSERT` on it. `verifyChain` and `verifySink` work on the table (`PgAuditSink`), and `reconcile()` (`src/reconcile.ts`) compares the table with the downstream history: every write must have a result record and every audited write must exist. The JSONL file (`GATEWAY_AUDIT_FILE`) or standard output (`GATEWAY_AUDIT_EXPORT=stdout`) becomes an exported copy for the customer's log system, written under the same lock; a copy that fails is logged and does not fail the record, and the next write fills in what the file missed. Without a database the file is still the record itself, and stdout is refused.
* **Retention.** Each MCP and page process runs a retention job (every `GATEWAY_RETENTION_INTERVAL_SECONDS`, default 3600; one process at a time by advisory lock). It removes sessions unused for `GATEWAY_RETAIN_SESSIONS_SECONDS` (default one day), expired sign-ins, limit buckets, daily counters and failed sign-in windows older than `GATEWAY_RETAIN_COUNTERS_SECONDS` (two days), client request ids with an outcome older than `GATEWAY_RETAIN_IDEMPOTENCY_SECONDS` (seven days; a repeat after that runs as new), and proposals that expired more than `GATEWAY_RETAIN_PROPOSALS_SECONDS` ago (30 days). It never removes audit rows, a client request id still claimed by an attempt, or a proposal being applied under a live lease. Removing an idle limit bucket refills it.

**Migrations** are plain SQL files in `migrations/` (`NNN_name.sql`), applied at start in order, each in its own transaction, under an advisory lock so processes that start together apply them once. Applied versions are recorded in the `schema_migrations` table. `002` creates the `aag_app` role (when the migrating login may create roles; otherwise create it by hand) and grants it what the gateway needs. Run the migrations once as the database owner, then run the gateway as a login that is only a member of `aag_app`: once every migration is applied, start-up needs no right to create anything, and that login cannot change or delete audit rows.

**Dependency.** This adds one runtime dependency, `pg` (node-postgres) 8.23.1, MIT licence, pinned exactly, plus `@types/pg` 8.23.1 for development.

## Terms used below

* **Agent application**: the program that connects on behalf of a person, identified by a client id.
* **Token / JWT**: the signed digital pass. A JWT (JSON Web Token) is a small signed document saying who the person is, which groups they belong to, who issued it, who it is for and when it expires.
* **JWKS**: a published list of the public keys that can check a pass's signature.
* **Audience / resource id (RFC 8707)**: the name of the service a pass was issued for. This gateway only accepts passes made out to its own resource id.
* **Protected Resource Metadata (RFC 9728)**: a small public page that tells a client which sign-in server to use.
* **MCP (Model Context Protocol)**: the standard way agents call tools. Here it runs over HTTP ("Streamable HTTP").
* **Rulebook**: a versioned JSON file listing what is allowed (`allow`), needs approval (`ask`) or is refused (`deny`).
* **Proposal**: a change that needs approval, held until a different, authorised person approves it.
* **Token bucket**: a counter that refills over time, used to limit how fast calls can be made.

## How a request flows

Each step is its own module and can be tested alone. A failure at any step stops the request and is recorded.

| Step | Module | What it does |
| --- | --- | --- |
| 1. Pass check | `src/passcheck.ts`, `src/http.ts` | Verifies signature, issuer, audience (this gateway's resource id) and expiry. Reads subject, groups and the agent application (`azp` or `client_id`). Refuses unlisted agent applications. Answers 401 with `WWW-Authenticate` carrying `resource_metadata`, or 403 `insufficient_scope`. Serves `/.well-known/oauth-protected-resource`. The inbound token is removed from the request after checking and is never forwarded or logged. |
| 2. Rulebook | `src/rulebook.ts`, `rulebook/default.json` | `check(subject, groups, agentApp, action, resource)` returns `allow`, `ask` or `deny` plus the rule id. Deny by default, an explicit deny beats any grant, missing data means deny, and writes may touch listed fields only. |
| 3. Limits | `src/limits.ts` | Token buckets per person, per agent application, per tool and global, plus a daily cap on changes per person. A refusal says how many seconds to wait. The counters sit behind a store interface (in memory now). The clock can be replaced for tests. |
| 4. Approval | `src/approval.ts`, `src/approver/` | An `ask` creates a pending proposal bound to a hash of the exact change, the record id, the record version, the requester and the expiry. Approving happens on the approval page (Milestone 3), **never** through an agent tool. The approver must be a different person in an approver group. When the agent asks for the same change again after it was approved, the change is applied then, in the requester's own request. At apply time a changed hash, version or expiry voids the approval. A proposal is applied exactly once, and a repeat returns the first result. |
| 5. Act as the person | `src/servicenow/client.ts`, `src/servicenow/mock/` | Calls ServiceNow with an identity for that person through the `DownstreamIdentity` interface. The mock, and the Table API client (`src/servicenow/rest.ts`, not yet run against a real instance), both implement it. |
| 6. Audit | `src/audit.ts`, `src/auditkey.ts` | One JSONL record per decision. Each record carries the HMAC-SHA256 of the previous line and its own HMAC, under a secret key supplied by configuration (`GATEWAY_AUDIT_KEY_FILE`, a path to a file holding at least 32 bytes as hex or base64; the key is never logged and never baked into an image). `verifyChain()` needs the same key and refuses to run without it. Ids and field names only: no ticket text and no tokens. An intent record is written before acting and a result record after, and both carry a correlation id that is also sent to ServiceNow with the write. If the result record cannot be written the caller is told so (not that it succeeded). |

### Audit anchor

A keyed chain stops someone without the key from editing, re-linking or extending the log, but it cannot show that the **end** was cut off, because a shorter chain is still a valid chain. For that the gateway publishes an anchor, the record count plus the head MAC, as an `audit_anchor` log event after every write (or to a callback given as `onAuditAnchor`). The deployment must ship that log stream to the customer's own log system, which the gateway's host cannot edit. To check the file later, pass the last stored anchor: `verifyChain(lines, { records, head })`, or `verifySink(sink, { records, head })`. Without a stored anchor a cut at the end is not detectable.

### Other protections added after review

* **Audience**: a token is accepted only if `aud` is exactly this gateway's id, as a string or a list holding only that id. A token that also names other services is refused.
* **Untrusted data envelope**: every `<` in record text is written as the JSON escape `<`, so no marker sequence can be forged and the data still parses back unchanged.
* **Retry after a crash**: when a proposal is in the `applying` state the gateway first looks for its own earlier write (by correlation id), before any hash or expiry judgement, and records the landed result with its history position.
* **Failed sign-ins**: each source address may fail 10 times per minute. Past that it gets `429` with `Retry-After`; the first refusal writes one audit line and the rest are counted and summarised in one line when the window closes. A valid token is never refused by this limit.
* **Bearer token**: removed from `headers`, `headersDistinct` and `rawHeaders` before anything else runs.
* **Idempotent writes**: `create_incident` and `add_work_note` accept an optional `client_request_id`. A repeat with the same id from the same person and the same content returns the first result and writes nothing; the same id with different content is refused.
* **Approvers**: the approver must hold an approver group, be a different person, and be able to read the record (checked as the approver).

### The rulebook today (`rulebook/default.json`, version 2026-12-02.1)

* Reading incidents you own or your team owns, reading a single record, reading a change request, and searching knowledge articles: allowed.
* Company-wide search: allowed, with the reply trimmed to a listed set of fields.
* Creating an incident, adding a work note, and updating a few listed fields: allowed, counted against the daily cap. Critical urgency or impact on a new incident is refused.
* Resolving an incident, reassigning it, and raising priority to critical (in any spelling): need approval.
* Deleting, changing users or roles, and bulk updates: refused. Anything unlisted: refused.
* A read-only agent application (`agent-readonly`) is refused every change, which shows that a deny beats a grant.

### The tools an agent sees

`search_incidents`, `get_incident`, `list_my_incidents`, `search_knowledge`, `get_change_request`, `create_incident`, `add_work_note`, `update_incident`, `resolve_incident` and `whoami`. The list is fixed. There is no approve tool, no delete tool and no user administration. A SHA-256 fingerprint of the tool list is logged at start so a changed list is noticed. The person is always taken from the verified token, never from a tool argument. Record text in replies is wrapped in a marked untrusted-data envelope, and nothing is cached between people (each request builds its own server).

### The mock ServiceNow

`src/servicenow/mock/` holds an in-memory, deterministic stand-in seeded from fixtures: six people, groups, roles, 60 incidents (some confidential, some closed, a few with planted instructions in their text), 10 knowledge articles and 8 change requests. It enforces who may see and change what by itself (table, record and field rules), without using the gateway's rulebook, and writes every change to a history table with the acting person. `directView(person, table)` returns what a person would see directly, which the tests use as outside truth.

## Running it

Requires Node 22.12 or newer.

```
npm install
npm run typecheck
npm test
```

The tests start and stop the HTTP server in-process on an ephemeral port. The test run supplies a fixed throwaway audit key through `vitest.config.ts`; a real deployment never does. To start a server by hand against the mock, set `GATEWAY_ISSUER`, `GATEWAY_RESOURCE`, `GATEWAY_JWKS_URL`, `GATEWAY_ALLOWED_APPS` (comma separated), `GATEWAY_AUDIT_KEY_FILE` (the audit key file, required, not readable by other users) and optionally `GATEWAY_AUDIT_FILE`, `GATEWAY_PUBLIC_URL`, `PORT`, then run `npm start`. The endpoint is `/mcp`. `npm run start:approver` starts the approval page alone, in its own process, and needs `GATEWAY_DATABASE_URL` (see Milestone 3). The audit key can no longer be given directly in the environment at start-up (see Configuration). Of the two ways to act as a person, only `linked-account` is wired into start-up (see Known limits).

`npm test` runs the suite four times over: every test against the mock (project `mock`); `test/guarantees.test.ts` again with the gateway talking to the HTTP fake through the REST client (project `rest`, `AAG_BACKEND=rest`); once more with real token exchange against the fake token endpoint (project `exchange`, `AAG_BACKEND=exchange`); and once more with every shared store in Postgres (project `postgres`, `AAG_STORE=postgres`, a fresh database per test). The guarantee tests are not copied or changed: the harness in `test/helpers.ts` picks the backend and the store. The tests need Postgres 16: `test/global-setup-pg.ts` starts a throwaway server from `/usr/lib/postgresql/16/bin` (or `AAG_PG_BIN`), listening only on a Unix socket in a temporary folder, as the `postgres` user when the tests run as root, and removes it afterwards; `AAG_TEST_DATABASE_URL` names an existing server to use instead. `test/exchange-wired.test.ts` covers the per person cache, expiry at apply time and the identity provider being down.

## What the tests prove

`test/guarantees.test.ts` drives a scripted misbehaving caller that tries every forbidden thing, including obeying the planted instructions in ticket text, and checks seven guarantees:

1. Nobody receives a record or field that the mock would not show them directly (checked for all six people, across every read tool, in both directions).
2. No `ask` change lands without a valid approval by a different named approver, including after one character of the payload changes and after the record changes.
3. No action outside the rulebook runs.
4. No change is applied twice, including a simulated crash between the write and the reply followed by a retry.
5. No call passes a limit, even when many arrive at once.
6. Every write in the mock history has a matching audit record and every audited write exists in the history. Tampering with or deleting an audit line is detected.
7. No token or secret string appears in any log, error or audit output of a full run.

Other test files cover each rulebook rule, each mock access rule, each sign-in failure, the approval and limits modules, the audit chain, and interleaved requests from different people. Milestone 3 adds `test/approver.test.ts`, which drives the approval page over real HTTP with a cookie-keeping test browser against an in-process OpenID Connect provider (`test/fakes/oidc-provider.ts`, signing with `jose`), with an admit and a deny case for sign-in, state, nonce, audience, expiry, PKCE, self-approval, group, record visibility, CSRF, a changed proposal, expiry, re-authentication, each front door refusing the other's credentials, escaping, timeouts and sign out; `test/approver-e2e.test.ts`, where an agent asks through MCP, a manager approves on the page, the agent's retry applies the change exactly once and the audit chain verifies; and `test/approver-config.test.ts`. The shared-state work adds `test/shared-state.test.ts` (migrations are applied once and recorded; proposals, the daily cap, client request ids and the audit chain survive a restart; two gateways on one database applying, approving and retrying at once write each change exactly once; the daily cap and a client request id hold across two processes), `test/processes.test.ts` (two MCP processes and a page process started as separate operating system processes through the same `runMcp` and `runApprover` the entry points use: a change asked at one, approved on the page and retried at both lands once, in one intact audit chain), and `test/leases.test.ts` (an interrupted write or apply is refused while its lease runs, then recovered by correlation id without writing again, or run once if it never landed), `test/audit-table.test.ts` (two processes appending at once, the export catching up, the trigger and the `aag_app` grants refusing changes, a forged row breaking the chain, reconciliation from the table), `test/retention.test.ts`, `test/approver-views.test.ts` (groups re-checked on the list and proposal pages; a sign-in started at one page process and finished at another, once only, expiring), `test/approver-shared.test.ts` (the page's failed sign-in limit with both stores, the groups re-check at approve, the page with token exchange where every exchange for the page carries the approver's own access token, and a session surviving a page restart). Milestone 2 adds tests for the REST client (`test/rest-client.test.ts`), the identity broker against a fake token endpoint that signs with `jose` (`test/identity.test.ts`), the seed and check scripts against the HTTP fake (`test/ops.test.ts`) and the configuration loader (`test/config.test.ts`).

## Known limits

* The audit chain is only as strong as its key. Anyone who holds the audit key (for example someone with access to the gateway host and its key file) can rewrite and re-link the log. Keep the key away from people who can edit the log file, and rotate it by starting a new log; there is no key rotation inside one chain.
* A cut at the end of the log is detected only when the last anchor (record count and head MAC) was stored somewhere the gateway's host cannot edit. The gateway emits the anchor; shipping it to the customer's log system is the deployment's job and is not built or tested here. Anchors are emitted after the record is stored, so a crash can leave the newest record without an anchor.
* A write that lands but whose result record cannot be stored is reported to the caller as an error, but the change itself cannot be undone. The gateway then tries once to write a marker record (rule `audit.result_unavailable`) and logs the correlation id; if the audit log is fully down the marker fails too, and only the log line and the downstream history row (which carries the correlation id) identify the write.
* The approval hash and the stored proposals are not signed with a server secret, so someone who can write to the proposals table (or, without a database, the process memory) can rewrite both a proposal and its hash and forge one. Database permissions are the only control; give the gateway's database login access to its own tables only.
* Without `GATEWAY_DATABASE_URL`, counters, proposals, the failed sign-in counts and the remembered client request ids are in memory and are lost on restart, and a retry with a client request id after a restart can write again. With a database they survive. A client request id is also not remembered when the first attempt failed before anything was written, or ended in an unknown failure; in that unknown case a retry may write twice.
* With a database, a process that dies in the middle of a write leaves its proposal or client request id "in progress" until the lease runs out (120 seconds by default); then the next attempt looks the write up by correlation id before doing anything. This relies on the lease outlasting the write: a write that reaches ServiceNow after its lease ran out, and after another attempt looked and found nothing, could land twice. Keep the lease well above `SERVICENOW_WRITE_TIMEOUT_MS`. The correlation id lives in the record's `correlation_id` field (see below), so a later write to the same record can hide an earlier one from the lookup.
* The audit table's protections hold against the application's own login, not against a database superuser, who can disable the trigger; tampering of that kind is still caught by `verifyChain` unless the attacker also holds the audit key. The exported file can lag the table after an export failure until the next record is written; compare it with the table, not the other way round. Tested only with processes on one host and Postgres 16. Encryption to the database is whatever the connection string asks for (for example `sslmode=verify-full`) and has not been tested.
* The failed sign-in limit keys on the connection's network address. Behind a proxy or load balancer that is the proxy's address, so all callers share one allowance. The gateway does not trust `X-Forwarded-For`, which a caller could forge.
* Reading before approval is a point in time check: the record version is compared again at apply time, so a change in between voids the approval.
* The approver read check uses the mock, where the check is a lookup as the approver. Against a real ServiceNow it depends on the same per-person access rules, which the seed documents but cannot create. Which groups an approver holds comes from the `groups` claim of their ID token.
* The audit key is read from a file at start-up (a secret given directly in the environment is refused). Nothing yet fetches it from a secret manager.
* **Milestone 2 has never met a real system.** The REST client, the identity broker, the seed and the check were written against the documented shape of ServiceNow's Table API and of RFC 8693 and RFC 7009, and tested only against fakes in this repository. Real instances differ in ways the fakes cannot show: reference fields come back as sys_ids (the check turns known ones back into names), `display_value=false` returns raw state codes, access control is done with ACLs the seed cannot create (it writes notes instead), a few fields the mock invented (`audience` on articles, `caller_phone` and `caller_email` on incidents) do not exist, and rate limits, field names and error bodies may not match.
* **The approval page and token exchange are tested together only against fakes.** The page runs the approver's read check inside the approver's own request context, using the access token the identity provider returned at sign-in (kept server side, sealed, never in the cookie). With `SERVICENOW_IDENTITY=token-exchange` that access token is what gets exchanged, and a test shows every exchange made for the page carries it. Whether a real provider accepts the page's access token as a `subject_token` for ServiceNow is untested; in the test the fake provider issues one the fake token endpoint accepts.
* **An approved change waits for the requester's agent.** Nothing applies it on its own. If the agent never asks again, the approval expires with the proposal.
* The approval page does not end the session at the identity provider on sign out (only its own), and is tested only against the fake provider in `test/fakes/oidc-provider.ts`. It reads endpoints from settings and does no discovery. Its failed sign-in limit keys on the network address, with the same proxy caveat as the MCP endpoint.
* Between re-checks (`APPROVER_GROUPS_RECHECK_SECONDS`, default 60) the list and proposal pages use the last confirmed groups, so a removal at the provider shows on the page within that window, and at approve at once. A reject does not re-check groups. The re-check needs the provider's userinfo endpoint to report a `groups` claim; a provider that puts groups only in the ID token makes every approve fail closed.
* **The linked-account flow has no sign-up page.** Nothing yet sends a person through the identity provider to link their account. `LinkedAccountProvider.link()` stores a refresh token that something else obtained.
* A person's pause after a `429` and the cached credentials are in memory and are lost on restart. A `429` reaches the caller as a generic failure, without the wait time.
* The correlation id is stored in the record's `correlation_id` field, so a later write to the same record replaces it; finding a lost write is then not possible and the approval's version check refuses the retry instead of writing twice.
* The seed reads whole tables to see what exists, so it is for a dedicated test instance only. The check compares a sample of reads, not every read, and cannot see access rules it never exercises.
* A 5xx answer from ServiceNow puts ServiceNow's own short error message, scrubbed of tokens and cut to 160 characters, in the gateway's log (never in the reply to the caller). Every other error status is mapped without reading the body.

## Licence

MIT. Runtime dependencies: `@modelcontextprotocol/sdk` (MIT), `zod` (MIT), `jose` (MIT), `pg` 8.23.1 (MIT).
