"""Failure drills for the Agent Access Gateway on the kind cluster (deploy/k8s/overlays/kind).

Every call goes through the test-client pod inside the cluster, the way an agent's traffic would; every fault is
a kubectl action. Tokens come from real sign-ins at the in-cluster Keycloak and are passed to the client on
standard input, never on a command line and never written down.

    python3 deploy/drills/kind_drills.py docs/deploy/2026-12-04-kind/drills.json [drill ...]

Drills: idp, backend, postgres, gateway_db, restart_approval, two_replicas, pod_loss.
"""
import json, subprocess, sys, time
from pathlib import Path

OUT = Path(sys.argv[1])
ONLY = sys.argv[2:]
CTX = ["--context", "kind-aag"]
SVC = "http://aag-gateway.aag.svc:8787"


def kc(*args, ns="aag", check=True, timeout=300, stdin=None):
    p = subprocess.run(["kubectl", *CTX, "-n", ns, *args], capture_output=True, text=True, timeout=timeout, input=stdin)
    if check and p.returncode != 0:
        raise RuntimeError(f"kubectl {' '.join(args)}: {p.stderr.strip()[-300:]}")
    return p.stdout.strip()


def client(*args, stdin=None, check=True):
    return kc("exec", "-i", "test-client", "--", "node", "/scripts/aag-client.mjs", *args, stdin=stdin, check=check, timeout=120)


def token(person, app="agent-helpdesk"):
    tok = client("raw-token", person, app).splitlines()[-1]
    if not tok.startswith("eyJ"):
        raise RuntimeError(f"no token for {person}")
    return tok


def try_token(person):
    p = subprocess.run(["kubectl", *CTX, "-n", "aag", "exec", "test-client", "--", "node", "/scripts/aag-client.mjs", "raw-token", person], capture_output=True, text=True, timeout=120)
    good = p.returncode == 0 and p.stdout.strip().startswith("eyJ")
    return {"signed_in": good, "error": None if good else (p.stderr.strip().splitlines() or ["?"])[-1][:160]}


def call(tok, tool, args=None, base=SVC):
    out = client("call-stdin", tool, json.dumps(args or {}), base, stdin=tok)
    return json.loads(out.splitlines()[-1])


def ok(r):
    return r.get("status") == 200 and not r.get("isError")


def pods(component="gateway"):
    data = json.loads(kc("get", "pods", "-l", f"app.kubernetes.io/component={component}", "-o", "json"))
    return [{"name": i["metadata"]["name"], "ip": i["status"].get("podIP")} for i in data["items"] if not i["metadata"].get("deletionTimestamp")]


def rollout(kind_name, ns="aag"):
    kc("rollout", "status", kind_name, "--timeout=300s", ns=ns)


results = []


def drill(name, expected):
    def deco(fn):
        def run():
            d = {"name": name, "expected": expected, "steps": [], "passed": False}
            t0 = time.monotonic()
            try:
                d["passed"] = bool(fn(d))
            except Exception as e:
                d["steps"].append({"error": f"{type(e).__name__}: {e}"})
            d["seconds"] = round(time.monotonic() - t0, 1)
            results.append(d)
            print(f"{'PASS' if d['passed'] else 'FAIL'} {name} ({d['seconds']}s)", flush=True)
        run.drill = name
        return run
    return deco


def step(d, what, value):
    d["steps"].append({"step": what, "saw": value})
    return value


def gateway_pods_ready():
    data = json.loads(kc("get", "pods", "-l", "app.kubernetes.io/component=gateway", "-o", "json"))
    out = []
    for i in data["items"]:
        if i["metadata"].get("deletionTimestamp"):
            continue
        ready = any(c["type"] == "Ready" and c["status"] == "True" for c in i["status"].get("conditions", []))
        out.append({"name": i["metadata"]["name"], "ip": i["status"].get("podIP"), "ready": ready})
    return out


@drill("idp", "Keycloak scaled to zero: gateway pods already running with cached keys keep serving people whose ServiceNow token they "
       "cached; a person never served is refused; new sign-ins fail; a gateway pod started while it is down stays unready and refuses "
       "or does not answer calls; once Keycloak is back every gateway pod becomes Ready and new people are served again.")
def idp(d):
    kc("rollout", "restart", "deploy/aag-gateway")
    rollout("deploy/aag-gateway")
    running = pods()
    alice, ben = token("alice.okafor"), token("ben.lindqvist")
    # Serve alice once on each running pod, so each holds the signing keys and her ServiceNow token.
    for p in running:
        step(d, f"before the outage: alice whoami on {p['name']}", call(alice, "whoami", base=f"http://{p['ip']}:8787"))
    try:
        kc("scale", "deploy/keycloak", "--replicas=0", ns="aag-identity")
        kc("wait", "--for=delete", "pod", "-l", "app=keycloak", "--timeout=120s", ns="aag-identity", check=False)
        cached = [step(d, f"keycloak at zero: alice whoami on running pod {p['name']} (cached)", call(alice, "whoami", base=f"http://{p['ip']}:8787"))
                  for p in running]
        b = step(d, "keycloak at zero: ben whoami through the Service (never served: needs an exchange)", call(ben, "whoami"))
        s = step(d, "keycloak at zero: new sign-in for dmitri", try_token("dmitri.volkov"))
        # The rollout adds one new pod (maxSurge 1, maxUnavailable 0); it cannot fetch the keys, so it must stay unready and
        # the running pods must stay in place.
        kc("rollout", "restart", "deploy/aag-gateway")
        time.sleep(45)
        names = {p["name"] for p in running}
        now = step(d, "45 s after a restart while keycloak is down: gateway pods and readiness", gateway_pods_ready())
        fresh = [p for p in now if p["name"] not in names]
        old = [p for p in now if p["name"] in names]
        fresh_calls = [step(d, f"alice whoami on the restarted pod {p['name']} (expect refused or no answer)",
                            call(alice, "whoami", base=f"http://{p['ip']}:8787") if p["ip"] else {"status": 0, "error": "no address"})
                       for p in fresh]
        served = step(d, "alice whoami through the Service during the stalled restart", call(alice, "whoami"))
    finally:
        kc("scale", "deploy/keycloak", "--replicas=1", ns="aag-identity")
        t0 = time.monotonic()
        rollout("deploy/keycloak", ns="aag-identity")
        step(d, "keycloak back, seconds to ready", round(time.monotonic() - t0, 1))
    t1 = time.monotonic()
    rollout("deploy/aag-gateway")
    step(d, "seconds for the gateway rollout to finish after keycloak was ready", round(time.monotonic() - t1, 1))
    after = step(d, "gateway pods after recovery", gateway_pods_ready())
    b2 = step(d, "ben whoami after recovery", call(ben, "whoami"))
    if b2.get("status") == 429:
        time.sleep(62)
        b2 = step(d, "ben whoami 62 s later (the failed sign-in limit for this address had tripped)", call(ben, "whoami"))
    return (len(running) == 2 and all(ok(r) for r in cached) and not ok(b) and not s["signed_in"]
            and len(fresh) >= 1 and not any(p["ready"] for p in fresh) and not any(ok(r) for r in fresh_calls)
            and len(old) == len(running) and all(p["ready"] for p in old) and ok(served)
            and len(after) == 2 and all(p["ready"] for p in after) and ok(b2))


@drill("backend", "The mock ServiceNow scaled to zero: calls fail with a clear error and nothing is written; service returns with it.")
def backend(d):
    alice = token("alice.okafor")
    kc("scale", "deploy/mock-servicenow", "--replicas=0", ns="aag-mock-servicenow")
    kc("wait", "--for=delete", "pod", "-l", "app=mock-servicenow", "--timeout=120s", ns="aag-mock-servicenow", check=False)
    r = step(d, "mock at zero; alice search_incidents", call(alice, "search_incidents", {"scope": "team"}))
    w = step(d, "alice create_incident", call(alice, "create_incident", {"short_description": "Kind drill: backend down (invented)", "urgency": "3", "impact": "3"}))
    kc("scale", "deploy/mock-servicenow", "--replicas=1", ns="aag-mock-servicenow")
    rollout("deploy/mock-servicenow", ns="aag-mock-servicenow")
    r2 = step(d, "mock back; alice search_incidents", call(alice, "search_incidents", {"scope": "team"}))
    return not ok(r) and not ok(w) and ok(r2)


@drill("postgres", "Keycloak's Postgres scaled to zero: the gateway does not use that database, so it keeps serving signed-in people; "
       "new sign-ins fail until Postgres returns.")
def postgres(d):
    alice = token("alice.okafor")
    step(d, "alice whoami before", call(alice, "whoami"))
    kc("scale", "statefulset/postgres", "--replicas=0", ns="aag-identity")
    kc("wait", "--for=delete", "pod/postgres-0", "--timeout=120s", ns="aag-identity", check=False)
    a = step(d, "postgres at zero; alice whoami", call(alice, "whoami"))
    s = step(d, "new sign-in for hana", try_token("hana.petrova"))
    kc("scale", "statefulset/postgres", "--replicas=1", ns="aag-identity")
    rollout("statefulset/postgres", ns="aag-identity")
    t0 = time.monotonic()
    s2 = {"signed_in": False}
    while not s2["signed_in"] and time.monotonic() - t0 < 180:
        time.sleep(5)
        s2 = try_token("hana.petrova")
    step(d, "seconds after postgres was ready until a new sign-in worked", round(time.monotonic() - t0, 1))
    return ok(a) and not s["signed_in"] and s2["signed_in"]


def audit_verify():
    gw = pods()[0]["name"]
    return json.loads(kc("exec", gw, "-c", "gateway", "--", "node", "/app/tools/audit-trail.mjs", "verify", "db", check=False) or "{}")


@drill("gateway_db", "The gateway's own database scaled to zero: the gateway refuses every call (fails closed) and nothing reaches ServiceNow; "
       "the approval page cannot sign anyone in; both recover on their own when the database returns.")
def gateway_db(d):
    alice = token("alice.okafor")
    step(d, "alice whoami before", call(alice, "whoami"))
    kc("scale", "statefulset/gateway-db", "--replicas=0", ns="aag-data")
    kc("wait", "--for=delete", "pod/gateway-db-0", "--timeout=120s", ns="aag-data", check=False)
    try:
        # In a cluster the database's address stays but nothing answers, so each call waits; the client gives up after 30 s.
        a = step(d, "database at zero; alice whoami", call(alice, "whoami"))
        w = step(d, "alice create_incident", call(alice, "create_incident", {"short_description": "Kind drill: gateway database down (invented)", "urgency": "3", "impact": "3", "client_request_id": f"kind-gdb-{int(time.time())}"}))
        try:
            page = subprocess.run(["kubectl", *CTX, "-n", "aag", "exec", "test-client", "--", "node", "/scripts/aag-client.mjs", "approver-list", "carla.mendes"], capture_output=True, text=True, timeout=150)
            step(d, "carla opens the approval page", {"exit": page.returncode, "last_line": ((page.stdout.strip().splitlines() or page.stderr.strip().splitlines() or ["?"])[-1])[:200]})
        except subprocess.TimeoutExpired:
            step(d, "carla opens the approval page", "no answer within 150 s")
        step(d, "pods during the outage (readiness checks the database, so pods go unready)", kc("get", "pods", "-l", "app.kubernetes.io/name=aag", "--no-headers"))
    finally:
        kc("scale", "statefulset/gateway-db", "--replicas=1", ns="aag-data")
        rollout("statefulset/gateway-db", ns="aag-data")
    t0 = time.monotonic()
    back = {}
    while time.monotonic() - t0 < 120:
        back = call(alice, "search_incidents", {"scope": "team"})
        if ok(back):
            break
        time.sleep(3)
    step(d, f"alice search_incidents after recovery ({round(time.monotonic() - t0)} s after the database was ready)", back)
    found = step(d, "the drill ticket must not exist", call(alice, "search_incidents", {"scope": "company", "query": "Kind drill: gateway database down"}))
    page2 = step(d, "carla's approval page after recovery", json.loads(client("approver-list", "carla.mendes").splitlines()[-1]))
    v = step(d, "audit chain check", audit_verify())
    return not ok(a) and not ok(w) and ok(back) and found.get("meta", {}).get("count", 0) == 0 and "proposals" in page2 and v.get("ok") is True


@drill("restart_approval", "Every gateway and approval page pod is replaced while a change waits for approval: the proposal stays in the shared "
       "database, is still on the page, and the requester's retry finds the same proposal.")
def restart_approval(d):
    alice = token("alice.okafor")
    args = {"number": "INC0010019", "close_code": "Solved (Permanently)", "close_notes": "Kind drill: restart mid approval (invented)."}
    p1 = step(d, "alice resolve_incident through the gateway", call(alice, "resolve_incident", args))
    seen1 = step(d, "carla's approval page", json.loads(client("approver-list", "carla.mendes").splitlines()[-1]))
    old = [p["name"] for p in pods("approver") + pods("gateway")]
    kc("rollout", "restart", "deploy/aag-approver", "deploy/aag-gateway")
    rollout("deploy/aag-approver")
    rollout("deploy/aag-gateway")
    step(d, "gateway and page pods replaced", {"old": old, "new": [p["name"] for p in pods("approver") + pods("gateway")]})
    seen2 = step(d, "carla's approval page after", json.loads(client("approver-list", "carla.mendes").splitlines()[-1]))
    p2 = step(d, "alice retries", call(alice, "resolve_incident", args))
    id1, id2 = p1.get("meta", {}).get("proposal_id"), p2.get("meta", {}).get("proposal_id")
    return bool(id1) and id1 in seen1["proposals"] and id1 in seen2["proposals"] and id2 == id1


@drill("two_replicas", "Two gateway pods, each called directly: the daily change cap (25 a person) holds across both, the same change asked at "
       "each pod is one proposal, and the audit table stays one valid chain.")
def two_replicas(d):
    carla = token("carla.mendes")
    ps = pods()
    made = {p["name"]: {"created": 0, "first_refusal": None} for p in ps}
    stamp = int(time.time())
    for i in range(30):
        p = ps[i % len(ps)]
        r = call(carla, "create_incident", {"short_description": f"Kind drill two replicas {i} (invented)", "urgency": "3", "impact": "3", "client_request_id": f"kind-2r-{stamp}-{i}"}, base=f"http://{p['ip']}:8787")
        if ok(r):
            made[p["name"]]["created"] += 1
        elif made[p["name"]]["first_refusal"] is None:
            made[p["name"]]["first_refusal"] = r.get("meta") or r
    step(d, "carla's changes, alternating between the pods called directly (daily cap is 25 per person)", made)
    alice = token("alice.okafor")
    args = {"number": "INC0010016", "close_code": "Solved (Permanently)", "close_notes": "Kind drill: two replicas (invented)."}
    ids = [call(alice, "resolve_incident", args, base=f"http://{p['ip']}:8787").get("meta", {}).get("proposal_id") for p in ps]
    step(d, "the same resolve asked at each pod: proposal ids", ids)
    v = step(d, "audit chain check of the audit table", audit_verify())
    total = sum(m["created"] for m in made.values())
    return len(ps) == 2 and total <= 25 and any(m["first_refusal"] for m in made.values()) and len(set(ids)) == 1 and ids[0] and v.get("ok") is True


def evict(pod):
    """Asks the API to evict a pod, the way a node drain does, so the PodDisruptionBudget is consulted."""
    body = json.dumps({"apiVersion": "policy/v1", "kind": "Eviction", "metadata": {"name": pod, "namespace": "aag"}})
    return subprocess.run(["kubectl", *CTX, "create", "--raw", f"/api/v1/namespaces/aag/pods/{pod}/eviction", "-f", "-"], input=body, capture_output=True, text=True)


@drill("pod_loss", "One gateway pod deleted while calls keep coming through the Service: the other pod keeps serving, the deleted one is "
       "replaced, and the PodDisruptionBudget keeps at least one pod during a voluntary eviction.")
def pod_loss(d):
    alice = token("alice.okafor")
    victim = pods()[0]["name"]
    proc = subprocess.Popen(["kubectl", *CTX, "-n", "aag", "delete", "pod", victim, "--wait=false"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    statuses, failures = [], []
    # Calls are paced a little; the per-person limit is shared across pods and still answers some with limit.person.
    t0 = time.monotonic()
    while time.monotonic() - t0 < 25:
        r = call(alice, "whoami")
        # A per-person rate limit refusal (limit.person) is an answer from a live pod: the limit is shared by all pods.
        good = ok(r) or r.get("meta", {}).get("rule") == "limit.person"
        statuses.append("ok" if good else "failed")
        if not good:
            failures.append(r)
        time.sleep(0.1)
    proc.wait()
    step(d, f"{len(statuses)} whoami calls through the Service while {victim} was deleted", {"ok": statuses.count("ok"), "failed": statuses.count("failed"), "failures": failures[:3]})
    rollout("deploy/aag-gateway")
    step(d, "pods after", [p["name"] for p in pods()])
    # Evict both pods back to back, as a careless drain would: the budget must let one go and keep the other.
    first, second = [p["name"] for p in pods()][:2]
    ev = evict(first)
    ev2 = evict(second)
    step(d, "evict one gateway pod (allowed: one stays)", {"pod": first, "exit": ev.returncode, "said": (ev.stdout or ev.stderr).strip()[:160]})
    step(d, "evict the other one straight after (expect refused by the PodDisruptionBudget)", {"pod": second, "exit": ev2.returncode, "said": (ev2.stdout or ev2.stderr).strip()[:200]})
    rollout("deploy/aag-gateway")
    return statuses.count("failed") == 0 and ev.returncode == 0 and ev2 is not None and ev2.returncode != 0


ALL = [idp, backend, postgres, gateway_db, restart_approval, two_replicas, pod_loss]
for fn in ALL:
    if not ONLY or fn.drill in ONLY:
        fn()
prev = json.loads(OUT.read_text()) if OUT.exists() and ONLY else {"drills": []}
merged = {r["name"]: r for r in prev.get("drills", [])}
merged.update({r["name"]: r for r in results})
OUT.write_text(json.dumps({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "cluster": "kind v0.25.0, Kubernetes v1.31.2, Calico v3.29.1", "drills": list(merged.values())}, indent=2) + "\n")
print(f"wrote {OUT}")
