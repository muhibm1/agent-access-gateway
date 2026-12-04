# Evidence: the local Docker Compose stack, 2026-12-04

**What this is.** A record of running the deployment kit (`deploy/compose/`) on one machine, with Docker Compose,
on 2026-12-04. It is not a cloud account and not a real company. The identity provider is a real Keycloak 26.5.2
with an invented realm (six invented people, eight groups). ServiceNow is still the mock from
`src/servicenow/mock/`, served over https by `deploy/mock-servicenow/server.ts`, which checks each token the
gateway sends with Keycloak's signing keys.

**What ran.** Images built from commit 55098ad (the gateway's shared Postgres state, the audit table as the
system of record, the approval page as its own process). The stack: Keycloak and its Postgres, the gateway's own
Postgres (`gateway-db`), a one-off migration step run as the database owner, the gateway, the approval page, the
mock ServiceNow and a log collector (Fluent Bit 3.2.10). Every image is pinned by version and digest except the
two built here. The gateway and the page run as user 10001, read-only, with every Linux capability dropped, and
get secrets only as files. They log in to the database as `aag_gateway`, a member of `aag_app` only.

The last full run followed `docs/runbook.md` parts 1 and 2 from a clean state (volumes removed, every secret made
new, images rebuilt). It passed without changes to the kit; the runbook's expected output was corrected in three
places (how `up` reports the migration step, what `ps` lists, the exact error while paused).

## Files

| File | What it shows | Result |
| --- | --- | --- |
| `services.txt`, `images.json` | what was running, and the exact images | all healthy |
| `expected-visibility.json` | what the mock lets each person see when they look directly | the outside truth for the next line |
| `prove.json` | six real sign-ins through Keycloak's login page; each person's calls through the gateway; cross checks; token exchange | 31 passed, 0 failed |
| `prove-approval.json` | alice asks to resolve an incident; she and ben cannot approve it; carla (a manager) signs in to the page and approves; a request without the page's form token is refused; alice's retry applies it once, as alice | 9 passed, 0 failed |
| `mock-servicenow-tokens.txt` | every token the mock accepted names the person and came from the gateway's exchange (`azp` agent-access-gateway) | no shared account |
| `audit-verify-table.json` | the audit chain in the `audit_log` table (the record) | ok |
| `audit-table-protection.json` | update, delete and truncate on `audit_log`, tried as `aag_gateway` and as the owner `aag` | refused for both |
| `audit-verify.json`, `audit-verify-anchor.json`, `audit-verify-approver.json` | the exported audit file, checked from the gateway, against the last anchor in the log, and from the page's container | ok, same head as the table |
| `audit-summary.json` | counts by stage, verdict and rule | |
| `audit-shipped.json` | lines in the audit file and lines the log collector shipped | equal |
| `gateway.log`, `approver.log` | the processes' own logs | no token in them (the proof greps all evidence for token-like strings) |
| `drills.json` | eight failure drills, below | see below |
| `rotation.txt` | rotating the audit key, both client secrets and the database password, then the approval proof again | see below |

## Drills (`deploy/drills/compose_drills.py`)

Each drill breaks one thing with a `docker compose` action, calls the gateway as an agent would, and records what
it expected, did and saw. "Passed" means the gateway behaved as the expected text says.

| Drill | What we did | What happened |
| --- | --- | --- |
| idp | stopped Keycloak | A person whose ServiceNow token was cached kept working; everyone else was refused; new sign-ins failed; a gateway restarted during the outage refused everyone. Recovered on its own. Fails closed. |
| backend | stopped the mock ServiceNow | Reads and writes failed with a clear error; nothing was written; recovered on its own. |
| postgres | stopped Keycloak's database | Signed-in people kept working (the gateway does not use that database); new sign-ins failed until it returned (working again within 5 seconds of it being healthy). |
| gateway_db | stopped the gateway's own database | Every call was refused, including reads (fails closed); the approval page could not sign anyone in; nothing reached ServiceNow. Recovered on its own as soon as the database was back. |
| collector | stopped the log collector | The gateway kept working; the shipped copy fell behind and caught up line for line on restart. |
| audit_unwritable | made the exported audit file read-only | The gateway kept working and kept recording in the table; once writable, the next write filled in the file, and file and table had the same chain head. |
| restart_approval | restarted the gateway and the page while a change waited for approval | The proposal stayed on carla's page, and alice's retry found the same proposal, not a new one. |
| two_replicas | ran a second gateway on the same database and audit file, and alternated calls | The daily change cap (25 a person) held across both replicas (13 + 12, then refused on both); the same change asked at each replica was one proposal; the audit chain stayed intact. |

## Rotation (`deploy/drills/compose_rotation.sh`)

`deploy/compose/rotate-secret.sh` changed the audit key, the gateway's and the page's client secrets (also at
Keycloak, through its admin API) and the `aag_gateway` database password (also in Postgres). After recreating the
gateway and the page, the approval proof passed again. The audit chain check with only the new key then reports a
break at record 2, as expected: the chain is checked with one key and the table cannot be emptied. The new
`verify-keys` command checks across the rotation with the retired key and the new key and reports where the new
key took over. Keep retired audit keys as long as the records.

## Findings for the gateway's code (not fixed here)

1. **The database password file is read but not used.** `GATEWAY_DATABASE_PASSWORD_FILE` is loaded, but
   `openDatabase` passes it next to `connectionString`, and node-postgres lets the address's empty password win, so
   the server sees none ("client password must be a string"). The kit works around it with a standard Postgres
   password file (`PGPASSFILE`, deprecated in node-postgres 9). Fix: parse the address into host, port, user and
   database and pass the password separately (as `deploy/tools/audit-trail.mjs` does).
2. **With the gateway's database down, the agent sees the raw infrastructure error** (`-32603 getaddrinfo
   ENOTFOUND gateway-db`) and the refusal is not audited (the audit writer lock is in the same database). It does
   fail closed.
3. **An identical repeat of an already applied approval is answered "already applied" even when the record has
   changed back since** (seen after the mock was reset: an incident open again, resolve asked again with the same
   notes, answer "done", nothing written). With a real ServiceNow, a reopened incident could hit this.
4. Carried over from earlier runs: during an IdP outage, a refusal for a call that needs a new exchange says
   "ServiceNow does not know you" (`CredentialNeededError` is a 401 `ServiceNowError`); when the signing keys cannot
   be fetched every token is "malformed", and those count toward the failed sign-in limit of the source address,
   so after about 10 of them every caller behind that address gets `429` for a minute, also just after recovery.
5. There is no health or readiness endpoint (the probes use `/.well-known/oauth-protected-resource` and the
   page's style sheet), readiness does not reflect the IdP or the database, and there is no built-in pause switch.
6. The rulebook path is fixed (`/app/rulebook/default.json`); changing it means a new image or a file mounted over it.
7. Earlier, at commit 664a859 (before shared state), we saw: limits and the daily cap counted per replica (25 + 25
   changes made), pending proposals lost on restart, and two processes writing one audit file breaking the chain.
   All three are fixed at 55098ad, as the drills above show.
