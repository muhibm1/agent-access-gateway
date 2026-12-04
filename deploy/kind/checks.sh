#!/usr/bin/env bash
# Records how the gateway runs on the kind cluster: pod security, secret file modes, network rules in force,
# the database, the audit table and the audit copies on standard output. Writes plain text files into the evidence folder given.
#   deploy/kind/checks.sh docs/deploy/2026-12-04-kind
set -uo pipefail
out="${1:?evidence folder}"
k=(kubectl --context "kind-${KIND_CLUSTER:-aag}")
gw="$("${k[@]}" -n aag get pod -l app.kubernetes.io/component=gateway -o jsonpath='{.items[0].metadata.name}')"

{
  echo "## versions"
  "${k[@]}" version 2>/dev/null | sed -n '1,3p'
  echo "## pods"
  "${k[@]}" get pods -A -o wide | grep -E 'NAMESPACE|aag'
  echo "## namespace aag pod security labels"
  "${k[@]}" get ns aag -o jsonpath='{.metadata.labels}'; echo
  echo "## gateway pod security context, as running"
  "${k[@]}" -n aag get pod "$gw" -o jsonpath='{.spec.securityContext}{"\n"}{range .spec.containers[*]}{.name}{": "}{.securityContext}{"\n"}{end}'
  echo "## process user inside the gateway container"
  "${k[@]}" -n aag exec "$gw" -c gateway -- node -e 'console.log("uid", process.getuid(), "gid", process.getgid(), "groups", process.getgroups().join(","))'
  echo "## root filesystem is read-only (expect EROFS)"
  "${k[@]}" -n aag exec "$gw" -c gateway -- node -e 'try{require("fs").writeFileSync("/app/x","x");console.log("WRITABLE")}catch(e){console.log(e.code)}'
  echo "## secret files: mode and owner (the gateway refuses any file other users can read)"
  "${k[@]}" -n aag exec "$gw" -c gateway -- node -e 'for (const f of ["audit.key","gateway-client-secret"]) { const s=require("fs").statSync("/run/secrets/aag/"+f); console.log(f, (s.mode&0o777).toString(8), "uid", s.uid, "gid", s.gid) }'
  echo "## network rules in force"
  "${k[@]}" -n aag get networkpolicy
  echo "## from the gateway pod: allowed destinations (expect an HTTP status)"
  "${k[@]}" -n aag exec "$gw" -c gateway -- node -e '
    const t = async (u) => { try { const r = await fetch(u, { signal: AbortSignal.timeout(5000) }); console.log("reached", u, r.status) } catch (e) { console.log("blocked", u, e.cause?.code ?? e.name) } };
    (async () => {
      await t("https://keycloak.aag-identity.svc:8443/realms/aag/.well-known/openid-configuration");
      await t("https://mock-servicenow.aag-mock-servicenow.svc:8443/healthz");
      console.log("## from the gateway pod: everything else (expect blocked)");
      await t("http://postgres.aag-identity.svc:5432/");
      await t("https://kubernetes.default.svc/version");
      await t("http://aag-approver.aag.svc:8788/login");
      await t("https://example.com/");
    })()'
  echo "## from the test client: the mock ServiceNow directly (expect blocked; only the gateway may call it)"
  "${k[@]}" -n aag exec test-client -- node -e 'fetch("https://mock-servicenow.aag-mock-servicenow.svc:8443/healthz",{signal:AbortSignal.timeout(5000)}).then(r=>console.log("reached",r.status),e=>console.log("blocked",e.cause?.code??e.name))'
  echo "## the gateway's database: reachable from the gateway pod, not from the test client (expect connected, then blocked)"
  tcp='const s=require("net").connect(5432,"gateway-db.aag-data.svc");s.setTimeout(5000);s.on("connect",()=>{console.log("connected");s.destroy()});s.on("timeout",()=>{console.log("blocked (timeout)");s.destroy()});s.on("error",e=>console.log("blocked",e.code))'
  "${k[@]}" -n aag exec "$gw" -c gateway -- node -e "$tcp"
  "${k[@]}" -n aag exec test-client -- node -e "$tcp"
  echo "## audit: the audit_log table in the database is the record; check its chain, from a gateway pod"
  "${k[@]}" -n aag exec "$gw" -c gateway -- node /app/tools/audit-trail.mjs verify db
  echo "## audit: the gateway's own login cannot change or remove audit rows (expect refused for all three)"
  "${k[@]}" -n aag exec "$gw" -c gateway -- node /app/tools/audit-trail.mjs try-change db
  echo "## audit: copies on each pod's standard output, for the cluster's log collection (records each container wrote since it last started; a restarted container's earlier lines are only in the cluster's log store)"
  for p in $("${k[@]}" -n aag get pod -l app.kubernetes.io/name=aag -o jsonpath='{.items[*].metadata.name}'); do
    c="$("${k[@]}" -n aag get pod "$p" -o jsonpath='{.spec.containers[0].name}')"
    echo "$p: $("${k[@]}" -n aag logs "$p" -c "$c" | grep -c '^{"v":1,"seq"')"
  done
  echo "## the migration Job, run as the database owner"
  "${k[@]}" -n aag get job aag-migrate
  "${k[@]}" -n aag logs job/aag-migrate | grep applied
} > "$out/cluster-checks.txt" 2>&1
grep -c . "$out/cluster-checks.txt"
