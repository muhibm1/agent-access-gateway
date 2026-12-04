# Evidence: a local Kubernetes cluster (kind), 2026-12-04

**What this is.** A record of running the Kubernetes manifests (`deploy/k8s/base` with the overlay
`deploy/k8s/overlays/kind`) on a one-node cluster made with kind v0.25.0 (Kubernetes v1.31.2) on one machine, on
2026-12-04. It is not a cloud account. The identity provider is a real Keycloak 26.5.2 with the invented realm from
`deploy/compose/keycloak/`; ServiceNow is still the mock. All traffic in the proof comes from a test client pod
inside the cluster, because the host cannot reach cluster addresses.

**What ran.** Images built from commit 55098ad. The cluster was made from nothing with
`KIND_CNI=calico deploy/kind/up.sh`: Calico v3.29.1 as the network plugin, namespaces `aag` (gateway, page,
migration Job, test client; pod security level "restricted" enforced), `aag-identity` (Keycloak and its Postgres),
`aag-mock-servicenow` and `aag-data` (the gateway's own Postgres). The gateway and the page run two replicas
each, as user 10001, read-only, with every capability dropped and seccomp `RuntimeDefault`; secrets are mounted as
files with mode 0440 for group 10001; the audit `audit_log` table is the record and each pod writes a copy of
its own audit records to its standard output.

During this run the Docker daemon under the cluster was stopped by the host and started again, so the whole node
restarted. Everything came back on its own: the gateway and page pods restarted twice while their database and
Keycloak were still starting, then became ready. The proof and drills below were run after that.

## Files

| File | What it shows | Result |
| --- | --- | --- |
| `prove.json` | the same scripted proof as the Compose run, from the test client pod: six real sign-ins, each person's results compared with what the mock shows them directly, cross checks, token exchange | 31 passed, 0 failed |
| `prove-approval.json` | ask through the gateway Service, approve on the page as a manager, apply once | 9 passed, 0 failed |
| `expected-visibility.json` | the mock's own view per person | |
| `cluster-checks.txt` | pod security as running, process user, read-only root file system, secret file modes, network rules, reachability from inside pods, the audit table check, refused changes to audit rows, audit copies per pod, the migration Job | see below |
| `drills.json` | seven failure drills | all passed |

`cluster-checks.txt` in short: uid 10001; writing to the root file system gives `EROFS`; secret files `440` owned by
group 10001; from a gateway pod Keycloak and the mock answer, while Keycloak's database, the Kubernetes API, the
approval page and the internet time out; the test client cannot reach the mock or the gateway's database; the
gateway's database login is refused update, delete and truncate on `audit_log`; the migration Job ran once as the
owner and applied migrations 1 and 2.

## Drills (`deploy/drills/kind_drills.py`)

| Drill | What we did | What happened |
| --- | --- | --- |
| idp | Keycloak scaled to zero, then gateway pods restarted while it was down | Callers were refused (`401`, "The token could not be read", because fresh pods could not fetch the signing keys); new sign-ins failed; restarted pods still became Ready. Recovered on its own about 20 seconds after Keycloak was back. Fails closed. |
| backend | mock ServiceNow scaled to zero | Reads and writes failed with a clear error; nothing written; recovered on its own. |
| postgres | Keycloak's database scaled to zero | Signed-in people kept working; new sign-ins failed; they worked again about 5 seconds after it was back. |
| gateway_db | the gateway's database scaled to zero | Every call hung until the client gave up (30 seconds), the approval page sign-in failed, nothing reached ServiceNow, and the pods stayed Ready. Recovered within a second of the database being back. Fails closed, but slowly (finding 2 below). |
| restart_approval | every gateway and page pod replaced while a change waited | The proposal stayed on the page and the retry found the same proposal. |
| two_replicas | carla's changes sent alternately straight to each gateway pod | The daily cap of 25 held across both pods; the same resolve asked at each pod gave one proposal; the audit chain stayed whole. |
| pod_loss | one gateway pod deleted while calls kept coming through the Service; then both pods evicted back to back | 72 of 72 calls answered (some by the shared per-person rate limit, which is an answer); the PodDisruptionBudget let the first eviction through and refused the second. |

## Network rules: an observation

On the first attempt, with kind's own network plugin (kindnet v20241023), every NetworkPolicy was accepted but
none was enforced: from the gateway pod the Kubernetes API, the internet, the approval page and the mock were all
reachable when they should not have been. kindnet enforces policy through an nftables queue, which the host's kernel
did not support; the rules failed to load without any error on the policy objects. With Calico (iptables) every
rule held. Check enforcement on any new cluster with `deploy/kind/checks.sh`; a policy that is accepted is not
proof that it is enforced.

## Findings for the gateway's code (not fixed here)

1. The database password file is not used (see the Compose README, finding 1). On Kubernetes the workaround
   needs an init container, because the Postgres client only reads a password file that nobody else can read,
   which a Secret volume cannot give to user 10001.
2. **No connection timeout to the database.** When the database's address exists but nothing answers (the normal
   case in Kubernetes when it is down), every call waits with no limit of its own (here, until the client gave up after
   30 seconds), and sign-in at the approval page fails. Readiness stays green. A connect timeout (`connectionTimeoutMillis`) and a readiness check of the
   database would turn this into a fast, visible refusal.
3. Readiness does not reflect the identity provider either: pods restarted while Keycloak is down become Ready but
   refuse every caller.
4. The audit copies on standard output are per pod and since the container last started; only the cluster's log
   store (or the table) has the whole trail. That is by design, and worth knowing when reading `kubectl logs`.

## Not run here

No cloud account, ingress, TLS in front of the gateway and page, managed database, more than one node, or real
ServiceNow. `deploy/k8s/overlays/example-cloud` shows what a cloud overlay needs; it has been rendered with
`kubectl kustomize`, never applied.
