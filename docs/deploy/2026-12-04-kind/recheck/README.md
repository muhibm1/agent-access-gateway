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
| `drills.json` | all seven drills in one pass, with the updated idp drill | 7 passed, 0 failed |
| `ingress-check.txt` | a pod in the `default` namespace calls the gateway, first unlabelled, then labelled | blocked, then reached (200) |
| `cluster-checks.txt` | `deploy/kind/checks.sh`: user 10001, read-only root, secret modes 440, network rules, audit table | as in the first run; audit chain ok, audit rows refused to the gateway login, migrations 1 to 3 applied |
| `drills-first-pass.json`, `drills-rest.json`, `drills-run1.json` | earlier drill runs, kept for the record (below) | see below |

The running pods show no init containers, no `PG*` settings and no `.pgpass` file. Both probes point at
`/healthz` and `/readyz`. From the test client, `/readyz` answered 200 with the database and the signing keys both
`ok`.

## What changed in the drills

- **gateway_db.** With the database at zero, the gateway refused at once with `gateway.unavailable`, and every
  gateway and approval page pod went unready. In the first run, calls hung for 30 seconds and the pods stayed
  Ready (finding 2 there). Because the pods were unready, the Service had no endpoints, so a later call failed to
  connect at all. The gateway recovered on its own once the database was back.
- **idp.** With readiness on `/readyz`, a pod that cannot fetch the signing keys stays unready. That is the
  intended design, and it closes finding 3 of the first run. The drill (`deploy/drills/kind_drills.py`) now
  expects this behaviour, and it scales Keycloak back up in a `finally` block, so a failed step can no longer
  leave Keycloak at zero for the drills after it. In the passing run:
  - Before the outage, alice was served once by each of the two running gateway pods.
  - With Keycloak at zero:
    - both running pods kept serving alice from their cache (200);
    - ben, never served, was refused with a clear message;
    - a new sign-in for dmitri failed.
  - A restart started while Keycloak was down added one new pod. After 45 seconds it was still unready and
    answered alice with `503` ("the sign-in server cannot be reached to check tokens"). The two running pods stayed
    Ready, and calls through the Service kept working.
  - Keycloak was ready again 20.7 seconds after it was scaled back up. The gateway rollout then finished
    6.6 seconds later, with both pods Ready, and ben was served.

## Earlier drill runs, kept for the record

- `drills-first-pass.json`: the old idp drill waited for restarted pods to become Ready while Keycloak was down and
  timed out. It stopped without scaling Keycloak back up, so the six drills after it failed too.
- `drills-rest.json`: those six drills run again on their own after Keycloak was restored. All six passed.
- `drills-run1.json`: the first one-pass run with the updated idp drill. Six drills passed. pod_loss failed because
  the Docker daemon under the cluster stopped partway through, which dropped the `kubectl exec` connection to the
  test client. The daemon was started again on its original data folder. The node restarted, every pod came back
  Ready on its own, and the one-pass run in `drills.json` was made after that.
