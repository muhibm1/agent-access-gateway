# Re-check on kind after the probe, ingress and password file changes, 2026-12-04

**What this is.** A second run of the kind proof, written later on the same day as `../README.md`. It covers
three changes:

- the probes: liveness now goes to `/healthz` and readiness to `/readyz`;
- the ingress rule: the gateway only admits namespaces labelled `aag.io/ingress: "true"`, plus the test client in
  the kind overlay;
- the password files: the `.pgpass` copies and their init containers are gone, and the password is passed only as
  its own setting from `GATEWAY_DATABASE_PASSWORD_FILE`.

**What ran.** Images built from commit 9b3adbb. The cluster was deleted and made again with
`KIND_CNI=calico deploy/kind/up.sh`, using secrets newly made by `deploy/compose/make-local-secrets.sh --force`.
The mock ServiceNow was restarted before the proof and before each drill run.

## Results

| File | What it shows | Result |
| --- | --- | --- |
| `prove.json` | six real sign-ins, each person's results compared with the mock's own view, cross checks, token exchange | 31 passed, 0 failed |
| `prove-approval.json` | ask, approve on the page as a manager, apply once | 9 passed, 0 failed |
| `drills-rest.json` | backend, postgres, gateway_db, restart_approval, two_replicas, pod_loss | 6 passed, 0 failed |
| `drills-first-pass.json` | the full drill run, which stopped at the idp drill (below) | idp failed; the six after it failed only because Keycloak was left at zero |
| `ingress-check.txt` | a pod in the `default` namespace calls the gateway, first unlabelled, then labelled | blocked, then reached (200) |
| `cluster-checks.txt` | `deploy/kind/checks.sh`: user 10001, read-only root, secret modes 440, network rules, audit table | as in the first run; audit chain ok, audit rows refused to the gateway login, migrations 1 to 3 applied |

The running pods show no init containers, no `PG*` settings and no `.pgpass` file. Both probes point at
`/healthz` and `/readyz`. From the test client, `/readyz` answered 200 with the database and the signing keys both
`ok`.

## What changed in the drills

- **gateway_db.** With the database at zero, the gateway refused at once with `gateway.unavailable`, and every
  gateway and approval page pod went unready. In the first run, calls hung for 30 seconds and the pods stayed
  Ready (finding 2 there). Because the pods were unready, the Service had no endpoints, so a later call failed to
  connect at all. The gateway recovered on its own once the database was back.
- **idp.** The drill restarts the gateway pods while Keycloak is at zero and then waits for them to become Ready.
  With readiness on `/readyz`, a pod that cannot fetch the signing keys stays unready. That is the intended new
  behaviour, and it closes finding 3 of the first run. The drill's wait therefore timed out after 300 seconds, and
  the drill stopped before scaling Keycloak back up.
  - What it did record before the timeout: alice, served before, kept working from the cache; ben, never served,
    was refused with a clear message; a new sign-in failed.
  - After Keycloak was scaled back up by hand, the gateway pods became Ready on their own.
  - The drill script still expects the old behaviour and was not changed.
