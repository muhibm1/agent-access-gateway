# Agent Access Gateway: operations runbook

This page is for the person who runs the gateway. The gateway sits between AI agents and ServiceNow: an agent
calls it on behalf of a signed-in person, it checks a written rulebook, acts in ServiceNow as that person, and
writes every decision to a tamper-evident audit log. Changes the rulebook marks "ask" wait on an approval page
until a second person (a manager) approves them.

**What this has been proven on.** Every command here was run on 2026-12-04 against two local setups: a Docker
Compose stack on one machine, and a one-node Kubernetes cluster made with kind. Neither is a cloud account.
ServiceNow is still the mock (an invented company with six invented people); the identity provider is a real
Keycloak 26.5.2 with an invented realm. Evidence: `docs/deploy/2026-12-04-compose/` and
`docs/deploy/2026-12-04-kind/`.

**Words used here.**
* *Identity provider (IdP)*: the sign-in service (here Keycloak). It issues tokens.
* *Token*: a short signed note from the IdP saying who a person is and which agent application acts for them.
* *Token exchange*: the gateway trades a person's token for one made out to ServiceNow, so ServiceNow sees the
  person, never a shared account.
* *Agent application*: a registered client at the IdP that agents use (here `agent-helpdesk`, `agent-readonly`).
* *Audit chain*: each audit record carries a keyed fingerprint (HMAC) of the one before, so a changed, removed or
  inserted record is detected by anyone holding the audit key. The `audit_log` table in the gateway's database is
  the record; copies go to a file (Compose) or to each pod's standard output (Kubernetes) for log collection.
* *Rulebook*: `rulebook/default.json`, built into the image. Anything not written there is refused.

All commands run from the repository folder. `dc` below stands for
`docker compose -f deploy/compose/docker-compose.yml`, and `k` for `kubectl --context kind-aag -n aag`.
Type them out in full; the shortcuts are only for reading.

## 1. Install

Needs: Docker with Compose v2, `openssl`, `python3`; for Kubernetes also `kind` and `kubectl`.

1. Make the local test secrets (certificates, keys, passwords; all random, all in the git-ignored
   `deploy/compose/.local/`). Nothing secret is ever printed.

       deploy/compose/make-local-secrets.sh --force
   Expect: `made local test secrets in .../deploy/compose/.local`

2. Build the image (one image, two entry points: the gateway and the approval page) and the mock ServiceNow.
   Behind a proxy that inspects https, name its certificate authority with `BUILD_CA=/path/to/ca.crt`.

       deploy/build-image.sh dev
   Expect, last line: `built agent-access-gateway:dev and aag-mock-servicenow:dev from <commit>`

3. Start the stack. The `migrate` step applies database changes as the database owner and exits; the gateway and
   the page then start as the `aag_gateway` login, which can add audit rows but never change or remove them.

       docker compose -f deploy/compose/docker-compose.yml up -d --wait
   Expect: `Container aag-migrate-1 Exited`, then every other service `Healthy` (about 60 to 90 seconds; Keycloak
   is the slow one). The migration step's own output:
   `docker compose -f deploy/compose/docker-compose.yml logs migrate` shows
   `{"applied_now":[1,2],"recorded":["001_shared_state.sql","002_audit_leases_logins.sql"]}` on a new database.

Kubernetes (kind): `KIND_CNI=calico deploy/kind/up.sh`. It makes the cluster, loads the images, turns the files in
`.local/` into Kubernetes Secrets, applies `deploy/k8s/overlays/kind`, runs the migration Job and waits.
Expect, at the end, `aag-gateway` and `aag-approver` with two pods each `Running`, and `aag-migrate` `Completed`.
Use Calico: kind's own network plugin silently enforced no network rules on our test host.
For a real cluster, start from `deploy/k8s/base` and see `deploy/k8s/overlays/example-cloud` (rendered, never run).
The network rule `aag-ingress` lets traffic reach the gateway (port 8787) and the approval page (port 8788) only
from pods in a namespace labelled `aag.io/ingress=true`. Label the namespace of your ingress controller or load
balancer, and of any agents that call from inside the cluster:
`kubectl label namespace <ingress namespace> aag.io/ingress=true`. Expect: requests through the ingress are answered;
from any other namespace they time out. Anyone who may label namespaces can let a namespace in, so keep that right
to cluster administrators. The kind overlay has no ingress controller and admits its `test-client` pod by its own
label instead.

## 2. Verify (go-live check)

Run all of these after every install or upgrade. Each must give the expected result before agents are let in.

    deploy/compose/prove.sh docs/deploy/<date>-compose
Expect, last line: `evidence written to ... (status 0)`. In that folder: `prove.json` and `prove-approval.json`
show `"failed": 0` (six real sign-ins, different people see different incidents, token exchange works, an approval
works end to end); `audit-verify-table.json` shows `"ok":true`; `audit-table-protection.json` shows `refused` for
update, delete and truncate, for both logins; `audit-shipped.json` shows the same count twice.

Kubernetes: `deploy/kind/prove.sh docs/deploy/<date>-kind` (expect `prove.json passed 31 failed 0` and
`prove-approval.json passed 9 failed 0`), then `deploy/kind/checks.sh docs/deploy/<date>-kind` and read
`cluster-checks.txt`: user 10001, `EROFS` for the root file system, secret files `440`, allowed destinations
`reached`, everything else `blocked`, the database `connected` from the gateway and `blocked` from the test client.

## 3. Daily health

    docker compose -f deploy/compose/docker-compose.yml ps
Expect seven services, each `Up ... (healthy)` except `log-collector` (`Up`, it has no health check):
approver, gateway, gateway-db, keycloak, log-collector, mock-servicenow, postgres. (`migrate` has finished and is
not listed.)

    docker compose -f deploy/compose/docker-compose.yml exec -T gateway node /app/tools/audit-trail.mjs verify db
Expect: `{"source":"audit_log table","anchor_checked":false,"ok":true,"records":<n>,"head":"<64 hex>"}`.
Write down `records` and `head` each day: next day, `verify db <records> <head>` must still say `"ok":true` (this
also catches records cut from the end).

    docker compose -f deploy/compose/docker-compose.yml exec -T gateway node /app/tools/audit-trail.mjs summary db
Expect: counts by stage, verdict and rule. A jump in `deny`, `limit.*` or `signin` records is worth a look.

    docker compose -f deploy/compose/docker-compose.yml logs --since 24h gateway approver
Look for `"level":"error"`. `audit_unavailable` means the audit file copy could not be written (the table still
has everything; see part 8). `tool_failed` with `ServiceNowUnavailableError` means ServiceNow was unreachable.

Kubernetes: `k get pods` (all `Running`, restarts not climbing), `k exec deploy/aag-gateway -c gateway -- node
/app/tools/audit-trail.mjs verify db`, and `k logs -l app.kubernetes.io/component=gateway --since=24h`.
The local test certificates last 30 days: run part 1 step 1 again before then.

## 4. Add or remove a person or an agent application

People and groups live at the identity provider, not in the gateway. Groups decide team scope and who may approve
(`team-managers`, `change-managers` in the rulebook).

* **Add a person:** in the Keycloak admin console (Compose: `https://localhost:8443/admin`, sign in as `admin` with
  the password in `deploy/compose/.local/keycloak.env`), realm `aag`, Users, Add user, set the groups. In real use
  people come from your directory. Check: `docker compose -f deploy/compose/docker-compose.yml run --rm client call <username> whoami` shows their `subject` and `groups`.
* **Remove a person:** disable the user in Keycloak. New sign-ins stop at once. A token already issued works until
  it expires (`accessTokenLifespan` 600 seconds in this realm), and the gateway's cached ServiceNow token for them
  lasts until 30 seconds before its own expiry. For an immediate stop, also pause (part 7).
* **Add an agent application:** create a public client with PKCE at Keycloak, give it the `gateway-audience`
  client scope (so its tokens are made out to the gateway) and the `servicenow.read` / `servicenow.write` scopes it
  should have; add its client id to `GATEWAY_ALLOWED_APPS` (Compose: `deploy/compose/docker-compose.yml`;
  Kubernetes: the `aag-config` literals) and restart the gateway:
  `docker compose -f deploy/compose/docker-compose.yml up -d gateway approver`.
  Expect: a call with a token from the new application is answered; before the change it is refused `401`.
* **Remove an agent application:** take it out of `GATEWAY_ALLOWED_APPS` and restart (immediate), and disable the
  client in Keycloak.

## 5. Change the rulebook

The rulebook is built into the image (`/app/rulebook/default.json`); there is no setting to point at another file.
1. Edit `rulebook/default.json` and raise its `version`. Review it like code: anything not written is refused.
2. Run the tests (`npm test`), build a new image tag (part 9), deploy it, and run part 2.
3. Check the new version is live:
   `docker compose -f deploy/compose/docker-compose.yml run --rm client call alice.okafor whoami`
   Expect: `"rulebook_version": "<new version>"`.
Proposals made under the old version are checked again against the new rulebook when applied; one the new
rulebook refuses is voided, nothing is written. The approver's groups are checked again too: an approval by someone
whose group the new rulebook no longer lists under `approverGroups` is voided (`approver_not_authorized`).

## 6. Rotate secrets

One script per secret for the Compose stack. It keeps the old file as `<name>.retired-<time>` and never prints a
value. After each, recreate what reads it and run part 2.

    deploy/compose/rotate-secret.sh <name>
    docker compose -f deploy/compose/docker-compose.yml up -d --force-recreate --wait gateway approver

| Secret | Name | What else changes | Expect |
| --- | --- | --- | --- |
| Audit key | `audit.key` | nothing | `rotated audit.key (old file kept as ...)` |
| Token encryption key (linked accounts) | `link.key` | stored links can no longer be read: people link again | same |
| Gateway client secret | `gateway-client-secret` | set at Keycloak through its admin API | `changed the secret of client agent-access-gateway at Keycloak` |
| Approval page client secret | `approver-client-secret` | set at Keycloak | `changed the secret of client aag-approver at Keycloak` |
| Gateway database password | `gateway-db-app-password` | `ALTER ROLE` in Postgres | `changed the aag_gateway password in Postgres` |

**The audit key needs care.** The chain is checked with one key, and the audit table can never be emptied (by
design), so after a rotation `verify db` reports a break at the first record of the old key. Check across the
rotation with both keys, oldest first:

    docker compose -f deploy/compose/docker-compose.yml run --rm -T --no-deps -v "$PWD/deploy/compose/.local/secrets/audit.key.retired-<time>:/run/keys/retired.key:ro" --entrypoint node gateway /app/tools/audit-trail.mjs verify-keys db /run/keys/retired.key /run/secrets/aag/audit.key
Expect: `"ok":true` and `key_starts` naming the record where the new key took over. Keep every retired audit key
for as long as you keep the audit records. Restart every gateway and page process together after rotating it.

Kubernetes: run the same script (it updates `.local/` and, for client secrets, Keycloak), then
`KIND_CNI=calico deploy/kind/up.sh` to refresh the Secrets, then `k rollout restart deploy/aag-gateway deploy/aag-approver`.
For the database password use `deploy/kind/set-db-app-password.sh` after the script (it changes the password in
the cluster's database too). A rehearsal on Compose is in `docs/deploy/2026-12-04-compose/rotation.txt`.

## 7. Pause and resume (kill switch)

There is no switch inside the gateway. Pause by stopping it; agents then get no answer at all, and nothing reaches
ServiceNow.

    docker compose -f deploy/compose/docker-compose.yml stop gateway approver
    docker compose -f deploy/compose/docker-compose.yml run --rm client call alice.okafor whoami
Expect: `"status": 0` and `"error": "TypeError: ENOTFOUND"` (the gateway's name is gone while it is stopped).

    docker compose -f deploy/compose/docker-compose.yml start gateway approver
Expect: `whoami` answers `"status": 200` again. Pending proposals, limits and sessions are kept in the database.

Kubernetes: `k scale deploy/aag-gateway deploy/aag-approver --replicas=0`, and back with `--replicas=2`.
To stop one agent application only, see part 4. To stop one person only, disable them at the IdP.

## 8. Read the audit trail for one incident

Start from what you know: a ServiceNow record number's `sys_id`, a person, a request id from a log line, or a
proposal id (`prp_...`). The tool prints every record of the matching requests, without the fingerprints.

    docker compose -f deploy/compose/docker-compose.yml exec -T gateway node /app/tools/audit-trail.mjs find db <text>
Expect: one JSON line per record, in order: `decision` (verdict and rule), `intent` and `result` for writes (with the
`correlationId` that also appears on the ServiceNow record), and `approval` records (who approved, when they
signed in). Then check the chain is whole: `verify db` (part 3). The log line for the same request carries the same
`requestId`. ServiceNow's own history (`sys_audit`) can be matched on `correlation_id`.

## 9. Upgrade and roll back

    deploy/build-image.sh <new-tag>
    AAG_TAG=<new-tag> docker compose -f deploy/compose/docker-compose.yml up -d --wait
Expect: `migrate` runs again (it prints `"applied_now":[...]`, empty when nothing is new), then the gateway and the
page restart on the new tag. Run part 2.

Roll back: `AAG_TAG=<old-tag> docker compose -f deploy/compose/docker-compose.yml up -d --wait`. Database
changes are forward only: an older image runs on a newer database only if the newer migrations only added
things. Read the new files in `migrations/` before you upgrade, and back up the database first
(`docker compose -f deploy/compose/docker-compose.yml exec -T gateway-db pg_dump -U aag aag > backup.sql`).

Kubernetes: load or push the new image, set its tag in your overlay (`images:`), then
`k delete job aag-migrate --ignore-not-found` and `kubectl apply -k <overlay>`. New pods wait (restarting) until
the migration Job completes; old pods keep serving until then. Roll back with
`k rollout undo deploy/aag-gateway` and `k rollout undo deploy/aag-approver`.
