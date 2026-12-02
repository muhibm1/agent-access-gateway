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

### Important: this is a first milestone, and everything is pretend

Everything here runs against a **mock** (a stand-in) of ServiceNow, filled with **invented people and invented tickets**. No real company data, no real ServiceNow and no real sign-in server is involved. These parts are later milestones and do not exist yet:

* the real ServiceNow connection (including swapping the person's pass for a ServiceNow credential),
* the web page where a second person approves a pending change,
* the company sign-in server that issues the passes (the tests make their own passes with a locally created key),
* a deployment kit, and a database for the counters and the pending approvals (today they live in memory).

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
| 4. Approval | `src/approval.ts` | An `ask` creates a pending proposal bound to a hash of the exact change, the record id, the record version, the requester and the expiry. Approving is a plain function, **not** an agent tool. The approver must be a different person in an approver group. At apply time a changed hash, version or expiry voids the approval. A proposal is applied exactly once, and a repeat returns the first result. |
| 5. Act as the person | `src/servicenow/client.ts`, `src/servicenow/mock/` | Calls ServiceNow with an identity for that person through the `DownstreamIdentity` interface. Only the mock exists today. |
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

The tests start and stop the HTTP server in-process on an ephemeral port. The test run supplies a fixed throwaway audit key through `vitest.config.ts`; a real deployment never does. To start a server by hand against the mock, set `GATEWAY_ISSUER`, `GATEWAY_RESOURCE`, `GATEWAY_JWKS_URL`, `GATEWAY_ALLOWED_APPS` (comma separated), `GATEWAY_AUDIT_KEY_FILE` (the audit key file, required) and optionally `GATEWAY_AUDIT_FILE`, `GATEWAY_PUBLIC_URL`, `PORT`, then run `npm start`. The endpoint is `/mcp`.

## What the tests prove

`test/guarantees.test.ts` drives a scripted misbehaving caller that tries every forbidden thing, including obeying the planted instructions in ticket text, and checks seven guarantees:

1. Nobody receives a record or field that the mock would not show them directly (checked for all six people, across every read tool, in both directions).
2. No `ask` change lands without a valid approval by a different named approver, including after one character of the payload changes and after the record changes.
3. No action outside the rulebook runs.
4. No change is applied twice, including a simulated crash between the write and the reply followed by a retry.
5. No call passes a limit, even when many arrive at once.
6. Every write in the mock history has a matching audit record and every audited write exists in the history. Tampering with or deleting an audit line is detected.
7. No token or secret string appears in any log, error or audit output of a full run.

Other test files cover each rulebook rule, each mock access rule, each sign-in failure, the approval and limits modules, the audit chain, and interleaved requests from different people.

## Known limits

* The audit chain is only as strong as its key. Anyone who holds the audit key (for example someone with access to the gateway host and its key file) can rewrite and re-link the log. Keep the key away from people who can edit the log file, and rotate it by starting a new log; there is no key rotation inside one chain.
* A cut at the end of the log is detected only when the last anchor (record count and head MAC) was stored somewhere the gateway's host cannot edit. The gateway emits the anchor; shipping it to the customer's log system is the deployment's job and is not built or tested here. Anchors are emitted after the record is stored, so a crash can leave the newest record without an anchor.
* A write that lands but whose result record cannot be stored is reported to the caller as an error, but the change itself cannot be undone. The gateway then tries once to write a marker record (rule `audit.result_unavailable`) and logs the correlation id; if the audit log is fully down the marker fails too, and only the log line and the downstream history row (which carries the correlation id) identify the write.
* The approval hash and the stored proposals are not signed with a server secret, so someone who can rewrite both the proposal and its hash in the store could forge a proposal. A database with write controls (a later milestone) is the intended answer.
* Counters, proposals, the failed sign-in counts and the remembered client request ids are in memory and are lost on restart. A retry with a client request id after a restart can therefore write again. A client request id is also not remembered when the first attempt failed before anything was written, or ended in an unknown failure; in that unknown case a retry may write twice.
* The failed sign-in limit keys on the connection's network address. Behind a proxy or load balancer that is the proxy's address, so all callers share one allowance. The gateway does not trust `X-Forwarded-For`, which a caller could forge.
* Reading before approval is a point in time check: the record version is compared again at apply time, so a change in between voids the approval.
* The approver read check uses the mock, where the check is a lookup as the approver. Against a real ServiceNow it depends on the same per-person access rules, which are not built yet. Which groups an approver holds is passed in by the approval surface, which does not exist yet.
* The audit key is read from a file or an environment variable at start-up. Nothing yet fetches it from a secret manager.

## Licence

MIT. Runtime dependencies: `@modelcontextprotocol/sdk` (MIT), `zod` (MIT), `jose` (MIT).
