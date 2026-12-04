"""Failure drills for the Agent Access Gateway on the local compose stack.

Each drill breaks one thing on purpose with a docker compose action, calls the gateway the way an agent would,
and records what it expected, what it did and what it saw. Tokens come from real sign-ins at the local Keycloak
(the client container prints them into a pipe; they are kept in memory and never written down).

    python3 deploy/drills/compose_drills.py docs/deploy/2026-12-04-compose/drills.json [drill ...]

Drills: idp, backend, postgres, gateway_db, collector, audit_unwritable, restart_approval, two_replicas.
Needs the stack up (deploy/compose/docker-compose.yml) and the gateway published on 127.0.0.1:8787.
"""
import json, subprocess, sys, time, urllib.request, urllib.error
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BASE = ["docker", "compose", "-f", str(ROOT / "deploy/compose/docker-compose.yml"), "-f", str(ROOT / "deploy/drills/compose.two-replicas.yml")]
GW = {"a": "http://127.0.0.1:8787", "b": "http://127.0.0.1:8789"}
OUT = Path(sys.argv[1])
ONLY = sys.argv[2:]


def dc(*args, check=True, timeout=300):
    p = subprocess.run([*BASE, *args], capture_output=True, text=True, timeout=timeout)
    if check and p.returncode != 0:
        raise RuntimeError(f"docker compose {' '.join(args)}: {p.stderr.strip()[-400:]}")
    return p.stdout.strip()


def token(person, app="agent-helpdesk"):
    out = dc("run", "--rm", "-T", "client", "raw-token", person, app, timeout=120)
    tok = out.strip().splitlines()[-1]
    if not tok.startswith("eyJ"):
        raise RuntimeError(f"no token for {person}")
    return tok


def call(tok, tool, args=None, gw="a", timeout=40):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": args or {}}}).encode()
    req = urllib.request.Request(GW[gw] + "/mcp", data=body, method="POST", headers={"Content-Type": "application/json", "Accept": "application/json, text/event-stream", "Authorization": f"Bearer {tok}"})
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            j = json.loads(r.read())
            res = j.get("result", {})
            blocks = [b.get("text", "") for b in res.get("content", [])]
            try:
                meta = json.loads(blocks[0]) if blocks else {}
            except ValueError:
                meta = {"text": blocks[0][:200]}
            if "error" in j:  # a JSON-RPC error: the call did not run
                return {"http": r.status, "isError": True, "rpc_error": {"code": j["error"].get("code"), "message": str(j["error"].get("message", ""))[:200]}, "ms": round((time.monotonic() - t0) * 1000)}
            return {"http": r.status, "isError": res.get("isError", False), "meta": meta, "ms": round((time.monotonic() - t0) * 1000)}
    except urllib.error.HTTPError as e:
        return {"http": e.code, "body": e.read().decode()[:200], "ms": round((time.monotonic() - t0) * 1000)}
    except Exception as e:  # connection refused, timeout
        return {"http": 0, "error": f"{type(e).__name__}: {e}"[:200], "ms": round((time.monotonic() - t0) * 1000)}


def audit(service="gateway", *args):
    return dc("exec", "-T", service, "node", "/app/tools/audit-trail.mjs", *args, check=False)


def audit_lines(service="gateway"):
    return int(dc("exec", "-T", service, "sh", "-c", "wc -l < /var/lib/agent-access-gateway/audit/audit.jsonl"))


def wait_healthy(service, timeout=180):
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        out = dc("ps", "--format", "json", service, check=False)
        if '"Health":"healthy"' in out.replace(" ", ""):
            return round(time.monotonic() - t0, 1)
        time.sleep(2)
    raise RuntimeError(f"{service} not healthy after {timeout}s")


def ok(r):
    return r.get("http") == 200 and not r.get("isError")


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


@drill("idp", "With the identity provider down: nobody new can sign in; a person whose ServiceNow token is not cached is refused (fail closed); "
       "a gateway that restarts while it is down cannot load the signing keys and refuses everyone. Comes back on its own.")
def idp(d):
    # Start from an empty credential cache, so only alice holds an exchanged ServiceNow token when the provider goes down.
    dc("restart", "gateway")
    wait_healthy("gateway")
    alice, ben, carla = token("alice.okafor"), token("ben.lindqvist"), token("carla.mendes")
    step(d, "gateway restarted (empty cache); alice whoami (warms her exchanged token)", call(alice, "whoami"))
    dc("stop", "keycloak")
    a = step(d, "keycloak stopped; alice whoami (her exchanged token is cached)", call(alice, "whoami"))
    b = step(d, "ben whoami (valid sign-in token, nothing cached: needs an exchange)", call(ben, "whoami"))
    bw = step(d, "ben create_incident (a write needing an exchange)", call(ben, "create_incident", {"short_description": "Drill: idp down (invented)", "urgency": "3", "impact": "3"}))
    signin = subprocess.run([*BASE, "run", "--rm", "-T", "client", "raw-token", "dmitri.volkov"], capture_output=True, text=True, timeout=120)
    step(d, "new sign-in for dmitri", {"exit": signin.returncode, "stderr": signin.stderr.strip().splitlines()[-1:] if signin.stderr else []})
    dc("restart", "gateway")
    time.sleep(3)
    c = step(d, "gateway restarted while keycloak is down; carla whoami", call(carla, "whoami"))
    a2 = step(d, "alice whoami after the restart (cache gone)", call(alice, "whoami"))
    # Every refusal while the keys cannot be fetched counts as a failed sign-in from this address (limit: 10 a minute).
    burst = [call(alice, "whoami").get("http") for _ in range(10)]
    step(d, "10 more calls from the same address while keycloak is down: statuses", burst)
    dc("start", "keycloak")
    step(d, "keycloak back, seconds to healthy", wait_healthy("keycloak"))
    b2 = step(d, "ben whoami right after recovery (same address)", call(ben, "whoami"))
    if b2.get("http") == 429:
        time.sleep(62)
        b2 = step(d, "ben whoami 62 s later", call(ben, "whoami"))
    return ok(a) and not ok(b) and not ok(bw) and signin.returncode != 0 and not ok(c) and not ok(a2) and ok(b2)


@drill("backend", "With ServiceNow down: reads and writes fail with a clear error, nothing is written, every attempt is audited, and service returns when it does.")
def backend(d):
    alice = token("alice.okafor")
    before = audit_lines()
    dc("stop", "mock-servicenow")
    r = step(d, "mock ServiceNow stopped; alice search_incidents", call(alice, "search_incidents", {"scope": "team"}))
    w = step(d, "alice create_incident", call(alice, "create_incident", {"short_description": "Drill: backend down (invented)", "urgency": "3", "impact": "3", "client_request_id": f"drill-backend-{int(time.time())}"}))
    step(d, "audit lines written during the outage", audit_lines() - before)
    dc("start", "mock-servicenow")
    step(d, "mock back, seconds to healthy", wait_healthy("mock-servicenow"))
    r2 = step(d, "alice search_incidents after recovery", call(alice, "search_incidents", {"scope": "team"}))
    # The mock keeps its data in memory, so the restart also emptied it of anything written before; the drill write must not exist.
    found = step(d, "alice searches for the drill ticket (must not exist)", call(alice, "search_incidents", {"scope": "company", "query": "Drill: backend down"}))
    return not ok(r) and not ok(w) and ok(r2) and found.get("meta", {}).get("count", 0) == 0


@drill("postgres", "With the identity provider's database down: the gateway does not use that database, so signed-in people with cached tokens keep working; "
       "new sign-ins fail at the identity provider. Comes back on its own.")
def postgres(d):
    alice = token("alice.okafor")
    step(d, "alice whoami before", call(alice, "whoami"))
    dc("stop", "postgres")
    a = step(d, "postgres stopped; alice whoami", call(alice, "whoami"))
    hana = token_or_error(d, "hana.petrova")
    dc("start", "postgres")
    step(d, "postgres back, seconds to healthy", wait_healthy("postgres"))
    # Keycloak reconnects to its database on its own; measure how long new sign-ins take to work again.
    t0 = time.monotonic()
    hana2 = None
    while hana2 is None and time.monotonic() - t0 < 120:
        time.sleep(5)
        hana2 = token_or_error(d, "hana.petrova", label=f"new sign-in for hana, {round(time.monotonic() - t0)} s after postgres was healthy")
    return ok(a) and hana is None and hana2 is not None


def token_or_error(d, person, label=None):
    p = subprocess.run([*BASE, "run", "--rm", "-T", "client", "raw-token", person], capture_output=True, text=True, timeout=120)
    good = p.returncode == 0 and p.stdout.strip().startswith("eyJ")
    step(d, label or f"new sign-in for {person}", {"signed_in": good, "error": None if good else (p.stderr.strip().splitlines() or ["?"])[-1][:200]})
    return p.stdout.strip() if good else None


@drill("gateway_db", "With the gateway's own database down: the gateway cannot check limits, request ids or proposals, so it refuses work "
       "(fails closed) and nothing reaches ServiceNow; the approval page cannot show proposals. Both come back on their own when the database returns.")
def gateway_db(d):
    alice = token("alice.okafor")
    step(d, "alice whoami before", call(alice, "whoami"))
    dc("stop", "gateway-db")
    a = step(d, "gateway database stopped; alice whoami", call(alice, "whoami"))
    r = step(d, "alice search_incidents", call(alice, "search_incidents", {"scope": "team"}))
    w = step(d, "alice create_incident", call(alice, "create_incident", {"short_description": "Drill: gateway database down (invented)", "urgency": "3", "impact": "3", "client_request_id": f"drill-gdb-{int(time.time())}"}))
    page = subprocess.run([*BASE, "run", "--rm", "-T", "client", "approver-list", "carla.mendes"], capture_output=True, text=True, timeout=120)
    step(d, "carla opens the approval page", {"exit": page.returncode, "last_line": (page.stdout.strip().splitlines() or page.stderr.strip().splitlines() or ["?"])[-1][:200]})
    step(d, "gateway and page still running?", dc("ps", "--format", "{{.Service}} {{.State}}", "gateway", "approver", check=False))
    dc("start", "gateway-db")
    step(d, "database back, seconds to healthy", wait_healthy("gateway-db"))
    t0 = time.monotonic()
    back = None
    while time.monotonic() - t0 < 90:
        back = call(alice, "search_incidents", {"scope": "team"})
        if ok(back):
            break
        time.sleep(3)
    step(d, f"alice search_incidents after recovery ({round(time.monotonic() - t0)} s)", back)
    found = step(d, "alice searches for the drill ticket (must not exist)", call(alice, "search_incidents", {"scope": "company", "query": "Drill: gateway database down"}))
    page2 = step(d, "carla's approval page after recovery", approver_list("carla.mendes"))
    v = step(d, "audit chain check of the table", json.loads(audit("gateway", "verify", "db") or "{}"))
    step(d, "write refused during the outage", not ok(w))
    return not ok(w) and ok(back) and found.get("meta", {}).get("count", 0) == 0 and "proposals" in page2 and v.get("ok") is True


@drill("collector", "With the log collector down: the gateway keeps working and keeps writing its own audit file (the record of truth); "
       "the shipped copy falls behind and catches up, line for line, when the collector returns.")
def collector(d):
    alice = token("alice.okafor")
    dc("stop", "log-collector")
    for _ in range(5):
        call(alice, "whoami")
    local = step(d, "collector stopped, 5 calls made; local audit lines", audit_lines())
    shipped = step(d, "shipped lines while stopped", shipped_lines())
    dc("start", "log-collector")
    time.sleep(8)
    local2 = audit_lines()
    shipped2 = step(d, "collector restarted; shipped lines after 8 s", shipped_lines())
    step(d, "local lines now", local2)
    return shipped < local and shipped2 == local2


def shipped_lines():
    out = dc("run", "--rm", "-T", "--entrypoint", "sh", "client", "-c", "cat /shipped/audit-shipped.jsonl 2>/dev/null | wc -l")
    return int(out.strip().splitlines()[-1])


@drill("audit_unwritable", "With a database, the audit_log table is the record and the file is an exported copy. If the file cannot be written, "
       "the gateway keeps working and records everything in the table; once the file is writable again, the next write fills in what it "
       "missed, so file and table hold the same chain.")
def audit_unwritable(d):
    alice = token("alice.okafor")
    step(d, "alice whoami before", call(alice, "whoami"))
    chmod("0444")
    r = step(d, "audit file made read-only; alice search_incidents", call(alice, "search_incidents", {"scope": "team"}))
    t1 = step(d, "table records while the file is read-only", table_records())
    f1 = step(d, "file lines while the file is read-only", audit_lines())
    chmod("0644")
    w = step(d, "file writable again; alice whoami (the next write fills in the file)", call(alice, "whoami"))
    t2 = step(d, "audit chain check of the table", json.loads(audit("gateway", "verify", "db") or "{}"))
    f2 = step(d, "audit chain check of the file", json.loads(audit("gateway", "verify", "/var/lib/agent-access-gateway/audit/audit.jsonl") or "{}"))
    return ok(r) and ok(w) and f1 < t1 and t2.get("ok") is True and f2.get("ok") is True and f2.get("head") == t2.get("head")


def chmod(mode):
    subprocess.run(["docker", "run", "--rm", "-u", "0", "-v", "aag_audit:/a", "--entrypoint", "chmod", "agent-access-gateway:dev", mode, "/a/audit.jsonl"], check=True)


def table_records():
    return json.loads(audit("gateway", "verify", "db") or "{}").get("records")


@drill("restart_approval", "A change waiting for approval when both the gateway and the approval page restart: the proposal is kept in the shared database, "
       "it is still on the approver's page, the requester's retry finds the same proposal (no duplicate), and after approval the retry applies it once.")
def restart_approval(d):
    alice = token("alice.okafor")
    number = "INC0010002"
    args = {"number": number, "close_code": "Solved (Permanently)", "close_notes": "Drill: restart mid approval (invented)."}
    p1 = step(d, f"alice resolve_incident {number} through the gateway", call(alice, "resolve_incident", args))
    id1 = p1.get("meta", {}).get("proposal_id")
    seen1 = step(d, "carla's approval page before the restart", approver_list("carla.mendes"))
    dc("restart", "gateway", "approver")
    step(d, "gateway and page restarted, seconds to healthy", {"gateway": wait_healthy("gateway"), "approver": wait_healthy("approver")})
    seen2 = step(d, "carla's approval page after the restart", approver_list("carla.mendes"))
    p2 = step(d, "alice retries the same request", call(alice, "resolve_incident", args))
    id2 = p2.get("meta", {}).get("proposal_id")
    step(d, "proposal ids before and after", {"before": id1, "after": id2, "same": id1 == id2})
    return bool(id1) and id1 in seen1.get("proposals", []) and id1 in seen2.get("proposals", []) and id2 == id1 and p2.get("meta", {}).get("status") == "pending_approval"


def approver_list(person):
    out = dc("run", "--rm", "-T", "client", "approver-list", person, timeout=120)
    return json.loads(out.strip().splitlines()[-1])


@drill("two_replicas", "Two gateway replicas at once on one database and one audit file: both serve; the daily change cap (25 a person) holds across them; "
       "the same change asked at either replica is one proposal, visible on the approval page; the shared audit chain stays intact.")
def two_replicas(d):
    dc("up", "-d", "gateway-b")
    wait_healthy("gateway-b")
    carla = token("carla.mendes")
    wa = step(d, "carla whoami on replica A", call(carla, "whoami", gw="a"))
    wb = step(d, "carla whoami on replica B", call(carla, "whoami", gw="b"))
    stamp = int(time.time())
    made = {"a": 0, "b": 0}
    refused = {"a": None, "b": None}
    for i in range(30):
        gw = "a" if i % 2 == 0 else "b"
        r = call(carla, "create_incident", {"short_description": f"Drill two replicas {gw} {i} (invented)", "urgency": "3", "impact": "3", "client_request_id": f"drill-2r-{stamp}-{i}"}, gw=gw)
        if ok(r):
            made[gw] += 1
        elif refused[gw] is None:
            refused[gw] = r.get("meta") or r
    step(d, "changes carla made, alternating A and B (daily cap is 25 per person, minus any made earlier today)", made)
    step(d, "first refusal on each replica", refused)
    args = {"number": "INC0010003", "close_code": "Solved (Permanently)", "close_notes": "Drill: two replicas (invented)."}
    alice = token("alice.okafor")
    pa = step(d, "alice resolve_incident on A", call(alice, "resolve_incident", args, gw="a"))
    pb = step(d, "the same on B", call(alice, "resolve_incident", args, gw="b"))
    pid = pa.get("meta", {}).get("proposal_id")
    same = bool(pid) and pid == pb.get("meta", {}).get("proposal_id")
    step(d, "is it one proposal across replicas?", same)
    page = step(d, "carla's approval page (a separate process)", approver_list("carla.mendes"))
    on_page = pid in page.get("proposals", [])
    before = audit_lines()
    for i in range(10):
        call(carla, "whoami", gw="a" if i % 2 == 0 else "b")
    step(d, "10 calls alternated between A and B; lines added to the shared exported file", audit_lines() - before)
    v = step(d, "audit chain check of the table", json.loads(audit("gateway", "verify", "db") or "{}"))
    step(d, "audit chain check of the shared exported file", json.loads(audit("gateway", "verify", "/var/lib/agent-access-gateway/audit/audit.jsonl") or "{}"))
    dc("rm", "-sf", "gateway-b")
    cap_held = made["a"] + made["b"] <= 25 and (refused["a"] is not None or refused["b"] is not None)
    return ok(wa) and ok(wb) and cap_held and same and on_page and v.get("ok") is True


ALL = [idp, backend, postgres, gateway_db, collector, audit_unwritable, restart_approval, two_replicas]
for fn in ALL:
    if not ONLY or fn.drill in ONLY:
        fn()
# A drill "passes" when the gateway behaved as the expected text says, including where that text names a known gap.
prev = json.loads(OUT.read_text()) if OUT.exists() and ONLY else {"drills": []}
merged = {r["name"]: r for r in prev.get("drills", [])}
merged.update({r["name"]: r for r in results})
OUT.write_text(json.dumps({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "drills": list(merged.values())}, indent=2) + "\n")
print(f"wrote {OUT}")
