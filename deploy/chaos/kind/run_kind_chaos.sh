#!/usr/bin/env bash
set -euo pipefail

# End-to-end Kubernetes (kind) chaos suite for the Triage HA Raft deployment.
#
# All tokens, domains and phone numbers below are generic placeholders.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"

CLUSTER_NAME="${KIND_CLUSTER_NAME:-triage-raft-chaos}"
KEEP_CLUSTER="${KEEP_CLUSTER:-0}"
REPLACE_EXISTING_CLUSTER="${REPLACE_EXISTING_CLUSTER:-0}"
RUN_ID="triage-chaos-$$-$(date +%s)"
CREATED_CLUSTER=0
OWNER_STAMPED=0
PREEXISTING_CLUSTER=0
OWNER_CONFIGMAP="triage-chaos-owner"
OWNER_NAMESPACE="default"
NAMESPACE="${KUBE_NAMESPACE:-default}"
KUBE_CONTEXT="kind-${CLUSTER_NAME}"

IMAGE_REPO="${TRIAGE_IMAGE_REPO:-triage-server}"
IMAGE_TAG="${TRIAGE_IMAGE_TAG:-chaos}"
IMAGE="${IMAGE_REPO}:${IMAGE_TAG}"

CLUSTER_TOKEN="chaos-cluster-secret-token"
ADMIN_TOKEN="chaos-admin-token"
RESPONDER_TOKEN="chaos-responder-token"
WEBHOOK_TOKEN="chaos-webhook-secret-token"
RELAY_TOKEN="chaos-relay-token"
WATCHDOG_TOKEN="chaos-watchdog-token"
API_TOKENS="${ADMIN_TOKEN}=chaos-admin=admin;${RESPONDER_TOKEN}=chaos-responder=incidents:read,incidents:write,devices:write"

for cmd in kind kubectl helm docker python3; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "[chaos][FAIL] required command not found: ${cmd}" >&2
    exit 1
  fi
done

TMP_DIR="$(mktemp -d)"
RAW_FILE="${TMP_DIR}/http_raw"
export KUBECONFIG="${KUBECONFIG:-$HOME/.kube/config}"

HTTP_STATUS="0"
HTTP_BODY=""

cleanup() {
  local status=$?
  if [[ "${CREATED_CLUSTER}" == "1" ]]; then
    if [[ "${KEEP_CLUSTER}" == "1" ]]; then
      echo "[chaos] KEEP_CLUSTER=1: leaving kind cluster '${CLUSTER_NAME}' running"
    else
      local owned=0
      if [[ "${OWNER_STAMPED}" == "1" ]]; then
        local owner_run_id
        owner_run_id="$(kubectl --context "${KUBE_CONTEXT}" -n "${OWNER_NAMESPACE}" get configmap "${OWNER_CONFIGMAP}" -o jsonpath='{.data.run_id}' 2>/dev/null || true)"
        if [[ "${owner_run_id}" == "${RUN_ID}" ]]; then
          owned=1
        else
          echo "[chaos] ownership marker run_id='${owner_run_id:-<missing>}' does not match this run '${RUN_ID}'" >&2
          echo "[chaos] WARNING: ownership marker unverified; leaving kind cluster '${CLUSTER_NAME}' for manual cleanup" >&2
        fi
      else
        echo "[chaos] WARNING: ownership marker unverified; leaving kind cluster '${CLUSTER_NAME}' for manual cleanup" >&2
      fi
      if [[ "${owned}" == "1" ]]; then
        echo "[chaos] deleting kind cluster '${CLUSTER_NAME}'"
        kind delete cluster --name "${CLUSTER_NAME}" >/dev/null 2>&1 || true
      fi
    fi
  else
    echo "[chaos] not deleting kind cluster '${CLUSTER_NAME}' (not created by this run)"
  fi
  rm -rf "${TMP_DIR}" 2>/dev/null || true
  exit "${status}"
}
trap cleanup EXIT

k() {
  kubectl --context "${KUBE_CONTEXT}" -n "${NAMESPACE}" "$@"
}

fail() {
  echo "[chaos][FAIL] $*" >&2
  echo "[chaos] --- diagnostics ---" >&2
  local pod
  for pod in triage-0 triage-1 triage-2; do
    echo "[chaos] raft status ${pod}:" >&2
    http_call "${pod}" "${CLUSTER_TOKEN}" GET /internal/raft/status
    echo "  HTTP ${HTTP_STATUS} ${HTTP_BODY}" >&2
  done
  k get pods -o wide >&2 || true
  k get pvc >&2 || true
  k get events --sort-by=.lastTimestamp 2>/dev/null | tail -n 30 >&2 || true
  for pod in triage-0 triage-1 triage-2; do
    echo "[chaos] logs ${pod} (tail):" >&2
    k logs "${pod}" --tail=40 >&2 || true
  done
  exit 1
}

# ---------------------------------------------------------------------------
# In-cluster HTTP via bash /dev/tcp (runtime image has bash, no curl/wget)
# ---------------------------------------------------------------------------
pod_http() { # pod token method path [body] [idem]
  local pod="$1" token="$2" method="$3" path="$4" body="${5:-}" idem="${6:-}"
  k exec "${pod}" -- bash -c '
    method="$1"; path="$2"; body="$3"; token="$4"; idem="$5"
    if ! exec 3<>/dev/tcp/127.0.0.1/8080 2>/dev/null; then
      exit 0
    fi
    if [ -n "$body" ]; then
      if [ -n "$idem" ]; then
        printf "%s %s HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nAuthorization: Bearer %s\r\nIdempotency-Key: %s\r\nContent-Length: %s\r\nConnection: close\r\n\r\n%s" \
          "$method" "$path" "$token" "$idem" "${#body}" "$body" >&3
      else
        printf "%s %s HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nAuthorization: Bearer %s\r\nContent-Length: %s\r\nConnection: close\r\n\r\n%s" \
          "$method" "$path" "$token" "${#body}" "$body" >&3
      fi
    else
      if [ -n "$idem" ]; then
        printf "%s %s HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer %s\r\nIdempotency-Key: %s\r\nConnection: close\r\n\r\n" \
          "$method" "$path" "$token" "$idem" >&3
      else
        printf "%s %s HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer %s\r\nConnection: close\r\n\r\n" \
          "$method" "$path" "$token" >&3
      fi
    fi
    timeout 5 cat <&3 || true
  ' _ "${method}" "${path}" "${body}" "${token}" "${idem}"
}

http_call() { # pod token method path [body] [idem]
  local pod="$1" token="$2" method="$3" path="$4" body="${5:-}" idem="${6:-}"
  HTTP_STATUS="0"
  HTTP_BODY=""
  : > "${RAW_FILE}"
  if ! pod_http "${pod}" "${token}" "${method}" "${path}" "${body}" "${idem}" > "${RAW_FILE}" 2>/dev/null; then
    return 0
  fi
  python3 - "${RAW_FILE}" <<'PY'
import re
import sys

path = sys.argv[1]
raw = open(path, "rb").read()
if not raw:
    open(path + ".status", "w").write("0")
    open(path + ".body", "wb").write(b"")
    sys.exit(0)
parts = raw.split(b"\r\n\r\n", 1)
if len(parts) != 2:
    parts = raw.split(b"\n\n", 1)
if len(parts) == 2:
    head, body = parts
else:
    head, body = raw, b""
first = head.split(b"\n", 1)[0].decode("utf-8", errors="replace").strip()
match = re.match(r"HTTP/\d\.\d\s+(\d+)", first)
status = int(match.group(1)) if match else 0
if b"transfer-encoding: chunked" in head.lower():
    out = b""
    rest = body.replace(b"\r\n", b"\n")
    while rest:
        line, _, rest = rest.partition(b"\n")
        size_token = line.split(b";", 1)[0].strip()
        try:
            size = int(size_token, 16)
        except ValueError:
            break
        if size == 0:
            break
        out += rest[:size]
        rest = rest[size + 1:]
    body = out
open(path + ".status", "w").write(str(status))
open(path + ".body", "wb").write(body)
PY
  HTTP_STATUS="$(cat "${RAW_FILE}.status")"
  HTTP_BODY="$(cat "${RAW_FILE}.body")"
}

parse_status_field() { # field < json
  python3 -c '
import json, sys

field = sys.argv[1]
try:
    d = json.load(sys.stdin)
except Exception:
    print("")
    sys.exit(0)
for key in ("status", "raft_status", "raftStatus", "data"):
    if isinstance(d.get(key), dict):
        d = d[key]
        break
lower = {str(k).lower(): v for k, v in d.items()}
lower.update({str(k).lower().replace("_", ""): v for k, v in d.items()})
if field == "role":
    value = str(lower.get("role", "")).lower()
    print("leader" if "leader" in value else value)
elif field == "mode":
    raw_mode = str(lower.get("cluster_mode", lower.get("clustermode", lower.get("mode", "normal"))))
    value = raw_mode.lower()
    print("degraded_minority" if ("degraded" in value or "minority" in value) else "normal")
elif field == "quorum_lost":
    value = lower.get("quorum_lost", lower.get("quorumlost", False))
    print("true" if value else "false")
elif field == "leader_id":
    value = lower.get("leader_id", lower.get("leaderid"))
    if isinstance(value, dict):
        value = value.get("Some", value.get("some"))
    print("" if value is None else value)
else:
    value = lower.get(field, "")
    print("" if value is None else value)
' "$1"
}

status_field() { # pod field
  local pod="$1" field="$2"
  http_call "${pod}" "${CLUSTER_TOKEN}" GET /internal/raft/status
  if [[ "${HTTP_STATUS}" != "200" ]]; then
    echo ""
    return 0
  fi
  printf '%s' "${HTTP_BODY}" | parse_status_field "${field}"
}

wait_for_leader() { # timeout_seconds
  local timeout="${1:-120}"
  local deadline=$((SECONDS + timeout))
  local pod role
  local -a found
  while (( SECONDS < deadline )); do
    found=()
    for pod in triage-0 triage-1 triage-2; do
      role="$(status_field "${pod}" role)"
      if [[ "${role}" == "leader" ]]; then
        found+=("${pod}")
      fi
    done
    if [[ ${#found[@]} -eq 1 ]]; then
      echo "${found[0]}"
      return 0
    fi
    sleep 2
  done
  return 1
}

wait_for_leader_excluding() { # excluded_pod timeout
  local exclude="$1"
  local timeout="${2:-90}"
  local deadline=$((SECONDS + timeout))
  local pod role
  local -a found
  while (( SECONDS < deadline )); do
    found=()
    for pod in triage-0 triage-1 triage-2; do
      [[ "${pod}" == "${exclude}" ]] && continue
      role="$(status_field "${pod}" role)"
      if [[ "${role}" == "leader" ]]; then
        found+=("${pod}")
      fi
    done
    if [[ ${#found[@]} -eq 1 ]]; then
      echo "${found[0]}"
      return 0
    fi
    sleep 1
  done
  return 1
}

wait_for_mode() { # pod want timeout
  local pod="$1" want="$2" timeout="${3:-40}"
  local deadline=$((SECONDS + timeout))
  local mode
  while (( SECONDS < deadline )); do
    mode="$(status_field "${pod}" mode)"
    if [[ "${mode}" == "${want}" ]]; then
      return 0
    fi
    sleep 2
  done
  return 1
}

wait_for_cluster_normal_all() { # timeout
  local timeout="${1:-120}"
  local deadline=$((SECONDS + timeout))
  local pod mode quorum_lost role all_ok leaders
  while (( SECONDS < deadline )); do
    all_ok=1
    leaders=0
    for pod in triage-0 triage-1 triage-2; do
      mode="$(status_field "${pod}" mode)"
      quorum_lost="$(status_field "${pod}" quorum_lost)"
      role="$(status_field "${pod}" role)"
      if [[ "${mode}" != "normal" || "${quorum_lost}" != "false" || -z "${role}" ]]; then
        all_ok=0
      fi
      if [[ "${role}" == "leader" ]]; then
        leaders=$((leaders + 1))
      fi
    done
    if [[ ${all_ok} -eq 1 && ${leaders} -eq 1 ]]; then
      return 0
    fi
    sleep 2
  done
  return 1
}

collection_contains() { # pod token path id
  local pod="$1" token="$2" path="$3" id="$4"
  http_call "${pod}" "${token}" GET "${path}"
  [[ "${HTTP_STATUS}" == "200" ]] || return 1
  grep -q "\"id\"[[:space:]]*:[[:space:]]*\"${id}\"" <<<"${HTTP_BODY}"
}

wait_for_collection_on_all() { # token path id timeout
  local token="$1" path="$2" id="$3" timeout="${4:-40}"
  local deadline=$((SECONDS + timeout))
  local pod all_ok
  while (( SECONDS < deadline )); do
    all_ok=1
    for pod in triage-0 triage-1 triage-2; do
      if ! collection_contains "${pod}" "${token}" "${path}" "${id}"; then
        all_ok=0
        break
      fi
    done
    if [[ ${all_ok} -eq 1 ]]; then
      return 0
    fi
    sleep 2
  done
  return 1
}

wait_for_contact_on_all() { # contact_id timeout
  wait_for_collection_on_all "${ADMIN_TOKEN}" /api/contacts "$1" "${2:-40}"
}

wait_for_rule_on_all() { # rule_id timeout
  wait_for_collection_on_all "${ADMIN_TOKEN}" /api/routing-rules "$1" "${2:-40}"
}

sink_stats() {
  k exec deploy/mock-sink -- python3 -c \
    'import urllib.request; print(urllib.request.urlopen("http://127.0.0.1:8099/stats").read().decode())'
}

# ---------------------------------------------------------------------------
# Preflight: never delete a pre-existing kind cluster unless explicitly asked.
# ---------------------------------------------------------------------------
if kind get clusters 2>/dev/null | grep -qx "${CLUSTER_NAME}"; then
  PREEXISTING_CLUSTER=1
  if [[ "${REPLACE_EXISTING_CLUSTER}" != "1" ]]; then
    echo "[chaos][FAIL] kind cluster '${CLUSTER_NAME}' already exists; refusing to delete it." >&2
    echo "[chaos] set REPLACE_EXISTING_CLUSTER=1 to replace it or choose another KIND_CLUSTER_NAME." >&2
    exit 1
  fi
fi

# ---------------------------------------------------------------------------
# Step 1: build the triage-server image first (avoids memory pressure while
#         running the 4-node kind cluster on smaller Docker VMs)
# ---------------------------------------------------------------------------
echo "[chaos] building ${IMAGE} from deploy/Dockerfile.api"
DOCKER_ARCH="$(docker info --format '{{.Architecture}}' | sed -e 's/aarch64/arm64/' -e 's/x86_64/amd64/')"
docker build --build-arg "TARGETARCH=${DOCKER_ARCH}" -f "${REPO_ROOT}/deploy/Dockerfile.api" -t "${IMAGE}" "${REPO_ROOT}"

# ---------------------------------------------------------------------------
# Step 2: create kind cluster (1 control-plane + 3 workers) and load image
# ---------------------------------------------------------------------------
if [[ "${PREEXISTING_CLUSTER}" == "1" ]]; then
  echo "[chaos] REPLACE_EXISTING_CLUSTER=1: deleting existing kind cluster '${CLUSTER_NAME}'"
  kind delete cluster --name "${CLUSTER_NAME}" >/dev/null
fi
echo "[chaos] creating kind cluster '${CLUSTER_NAME}' (1 control-plane + 3 workers)"
kind create cluster --name "${CLUSTER_NAME}" --config "${SCRIPT_DIR}/kind-cluster.yaml" --wait 180s
CREATED_CLUSTER=1
kubectl --context "${KUBE_CONTEXT}" -n "${OWNER_NAMESPACE}" create configmap "${OWNER_CONFIGMAP}" \
  --from-literal=run_id="${RUN_ID}" >/dev/null
OWNER_STAMPED=1
k cluster-info >/dev/null
kind load docker-image "${IMAGE}" --name "${CLUSTER_NAME}"

# ---------------------------------------------------------------------------
# Step 3: deploy mock sink and create shared secret
# ---------------------------------------------------------------------------
echo "[chaos] deploying in-cluster mock sink"
k apply -f "${SCRIPT_DIR}/mock-sink-manifest.yaml"
k rollout status deployment/mock-sink --timeout=120s

echo "[chaos] creating secret triage-cluster-secret"
k create secret generic triage-cluster-secret \
  --from-literal=TRIAGE_CLUSTER_AUTH_TOKEN="${CLUSTER_TOKEN}" \
  --from-literal=TRIAGE_API_TOKENS="${API_TOKENS}" \
  --from-literal=TRIAGE_WEBHOOK_TOKEN="${WEBHOOK_TOKEN}" \
  --dry-run=client -o yaml | k apply -f -

# ---------------------------------------------------------------------------
# Step 4: install Helm chart in HA mode
# ---------------------------------------------------------------------------
cat > "${TMP_DIR}/env-values.yaml" <<EOF
env:
  TRIAGE_PUBLIC_BASE_URL: "http://triage.example.com"
  TRIAGE_ALLOW_ANON_DEV: "false"
  TRIAGE_APNS_RELAY_URL: "http://mock-sink:8099"
  TRIAGE_APNS_ALLOW_INSECURE_HTTP_FOR_TESTING: "true"
  TRIAGE_APNS_RELAY_AUTH_TOKEN: "${RELAY_TOKEN}"
  TRIAGE_SMS_GATEWAY_URL: "http://mock-sink:8099/sms"
  TRIAGE_SMS_GATEWAY_MODE: "http_json"
  TRIAGE_TEST_REDIRECT_PHONE: "+15550100"
  TRIAGE_WATCHDOG_URL: "http://mock-sink:8099"
  TRIAGE_WATCHDOG_TOKEN: "${WATCHDOG_TOKEN}"
  TRIAGE_WEBHOOK_TOKEN: "${WEBHOOK_TOKEN}"
  TRIAGE_API_TOKENS: "${API_TOKENS}"
EOF

echo "[chaos] installing Helm chart (cluster.enabled=true, replicas=3, hard anti-affinity)"
helm upgrade --install triage "${REPO_ROOT}/deploy/chart/triage" \
  --kube-context "${KUBE_CONTEXT}" \
  -n "${NAMESPACE}" \
  --set cluster.enabled=true \
  --set cluster.replicas=3 \
  --set cluster.podAntiAffinity=hard \
  --set cluster.existingAuthSecret=triage-cluster-secret \
  --set cluster.electionTimeoutMs=600 \
  --set cluster.heartbeatMs=150 \
  --set cluster.quorumTimeoutMs=2000 \
  --set cluster.snapshotThreshold=20 \
  --set cluster.pdb.enabled=true \
  --set cluster.pdb.minAvailable=2 \
  --set web.enabled=false \
  --set image.repository="${IMAGE_REPO}" \
  --set image.tag="${IMAGE_TAG}" \
  --set image.pullPolicy=Never \
  -f "${TMP_DIR}/env-values.yaml"

# ---------------------------------------------------------------------------
# Step 5: verify rollout, topology, PDB, DNS, leader, forwarding
# ---------------------------------------------------------------------------
echo "[chaos] waiting for StatefulSet rollout (3/3 Ready)"
k rollout status statefulset/triage --timeout=180s

running_pods="$(k get pods -l app.kubernetes.io/name=triage --field-selector=status.phase=Running -o name | wc -l | tr -d ' ')"
[[ "${running_pods}" -eq 3 ]] || fail "expected 3 running triage pods, got ${running_pods}"

distinct_nodes="$(k get pods -l app.kubernetes.io/name=triage -o jsonpath='{range .items[*]}{.spec.nodeName}{"\n"}{end}' | sed '/^$/d' | sort -u | wc -l | tr -d ' ')"
[[ "${distinct_nodes}" -eq 3 ]] || fail "hard podAntiAffinity violated: pods span ${distinct_nodes} nodes (want 3)"
echo "[chaos] 3 pods scheduled on 3 distinct Kubernetes nodes"

pdb_min="$(k get pdb triage -o jsonpath='{.spec.minAvailable}')"
[[ "${pdb_min}" == "2" ]] || fail "PDB triage minAvailable=${pdb_min}, want 2"
echo "[chaos] PDB triage minAvailable=2 verified"

if ! k exec triage-0 -- getent hosts "triage-1.triage-headless.${NAMESPACE}.svc.cluster.local" >/dev/null 2>&1; then
  k exec triage-0 -- bash -c "cat < /dev/null > /dev/tcp/triage-1.triage-headless.${NAMESPACE}.svc.cluster.local/8080" \
    || fail "headless DNS lookup/connect to triage-1 failed"
fi
echo "[chaos] headless Service DNS verified"

leader_pod="$(wait_for_leader 120)" || fail "no single Raft leader elected across triage-0/1/2"
echo "[chaos] Raft leader elected: ${leader_pod}"
wait_for_cluster_normal_all 60 || fail "cluster did not reach normal mode with one leader"

follower_pod=""
for pod in triage-0 triage-1 triage-2; do
  if [[ "${pod}" != "${leader_pod}" ]]; then
    role="$(status_field "${pod}" role)"
    if [[ -n "${role}" && "${role}" != "leader" ]]; then
      follower_pod="${pod}"
      break
    fi
  fi
done
[[ -n "${follower_pod}" ]] || fail "could not identify a follower pod"

contact_id="k8s-fwd-contact"
http_call "${follower_pod}" "${ADMIN_TOKEN}" POST /api/contacts \
  "{\"id\":\"${contact_id}\",\"name\":\"K8s Forwarded Contact\",\"role\":\"responder\",\"phone\":\"+15550100\",\"push_enabled\":true,\"sms_enabled\":true,\"is_external\":false}" \
  "k8s-fwd-create-1"
if [[ "${HTTP_STATUS}" != "200" && "${HTTP_STATUS}" != "201" ]]; then
  fail "follower ${follower_pod} write forwarding returned HTTP ${HTTP_STATUS}: ${HTTP_BODY}"
fi
wait_for_contact_on_all "${contact_id}" 40 || fail "forwarded contact did not replicate to all 3 pods"
echo "[chaos] follower write forwarding verified across all 3 pods"

# ---------------------------------------------------------------------------
# K8s Pod Kill Chaos: force-delete the leader pod
# ---------------------------------------------------------------------------
old_leader_term="$(status_field "${leader_pod}" current_term)"
old_leader_uid="$(k get pod "${leader_pod}" -o jsonpath='{.metadata.uid}')"
echo "[chaos] K8s pod kill chaos: deleting leader pod ${leader_pod} (term=${old_leader_term}, grace-period=0)"
k delete pod "${leader_pod}" --grace-period=0 --force --wait=false >/dev/null

# Wait for a new leader election: either one of the surviving 2 pods takes leadership
# immediately while ${leader_pod} is down, OR (if kind recreates the container faster
# than one election timeout) the cluster completes a strictly higher-term election
# after the pod UID changes.
new_leader_pod=""
failover_deadline=$((SECONDS + 90))
while (( SECONDS < failover_deadline )); do
  for pod in triage-0 triage-1 triage-2; do
    if [[ "${pod}" == "${leader_pod}" ]]; then
      cur_uid="$(k get pod "${leader_pod}" -o jsonpath='{.metadata.uid}' 2>/dev/null || true)"
      [[ -n "${cur_uid}" && "${cur_uid}" != "${old_leader_uid}" ]] || continue
    fi
    role="$(status_field "${pod}" role)"
    cur_term="$(status_field "${pod}" current_term)"
    if [[ "${role}" == "leader" ]]; then
      if [[ "${pod}" != "${leader_pod}" ]] || (( ${cur_term:-0} > ${old_leader_term:-0} )); then
        new_leader_pod="${pod}"
        break 2
      fi
    fi
  done
  sleep 1
done
[[ -n "${new_leader_pod}" ]] \
  || fail "cluster did not elect a new leader (term > ${old_leader_term}) after deleting ${leader_pod}"
echo "[chaos] new leader elected after pod kill: ${new_leader_pod} (term=$(status_field "${new_leader_pod}" current_term))"

k rollout status statefulset/triage --timeout=180s
deadline=$((SECONDS + 120))
while (( SECONDS < deadline )); do
  ready="$(k get pod "${leader_pod}" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null || true)"
  [[ "${ready}" == "True" ]] && break
  sleep 2
done
[[ "${ready:-}" == "True" ]] || fail "recreated pod ${leader_pod} did not become Ready"

ordinal="${leader_pod##*-}"
pvc_name="data-triage-${ordinal}"
pvc_phase="$(k get pvc "${pvc_name}" -o jsonpath='{.status.phase}' 2>/dev/null || true)"
[[ "${pvc_phase}" == "Bound" ]] || fail "PVC ${pvc_name} phase=${pvc_phase}, want Bound"
mounted_pvc="$(k get pod "${leader_pod}" -o jsonpath='{range .spec.volumes[?(@.name=="data")]}{.persistentVolumeClaim.claimName}{end}')"
[[ "${mounted_pvc}" == "${pvc_name}" ]] || fail "recreated pod mounts PVC '${mounted_pvc}', want ${pvc_name}"
echo "[chaos] PVC ${pvc_name} reattached to recreated pod ${leader_pod}"

wait_for_cluster_normal_all 90 || fail "cluster did not return to normal mode after pod kill"
wait_for_contact_on_all "${contact_id}" 40 || fail "state inconsistent after pod kill: contact missing on a pod"
echo "[chaos] pod kill recovery verified: new leader, PVC reattach, state consistent"

# ---------------------------------------------------------------------------
# Seed complete routing/device fixture before DEGRADED-MINORITY testing so the
# surviving pod matches the critical alert and dispatches to mock-sink.
# ---------------------------------------------------------------------------
seed_pod="$(wait_for_leader 60)" || fail "no Raft leader available to seed emergency routing fixture"
echo "[chaos] seeding emergency routing/device fixture via ${seed_pod}"

emerg_contact_id="k8s-emerg-contact"
emerg_device_id="k8s-emerg-dev"
emerg_template_id="k8s-emerg-tpl"
emerg_path_id="k8s-emerg-path"
emerg_rule_id="k8s-emerg-rule"

seed_request() { # method path body idempotency_key label
  local method="$1" path="$2" body="$3" idem="$4" label="$5"
  http_call "${seed_pod}" "${ADMIN_TOKEN}" "${method}" "${path}" "${body}" "${idem}"
  if [[ "${HTTP_STATUS}" != "200" && "${HTTP_STATUS}" != "201" ]]; then
    fail "seeding ${label} failed with HTTP ${HTTP_STATUS}: ${HTTP_BODY}"
  fi
}

seed_request POST /api/contacts \
  "{\"id\":\"${emerg_contact_id}\",\"name\":\"Kind Emergency Contact\",\"role\":\"responder\",\"phone\":\"+15550100\",\"push_enabled\":true,\"sms_enabled\":true,\"is_external\":false}" \
  "k8s-emerg-seed-contact" "emergency contact"
seed_request POST /api/devices \
  "{\"id\":\"${emerg_device_id}\",\"contact_id\":\"${emerg_contact_id}\",\"name\":\"Kind Emergency iPhone\",\"platform\":\"ios\",\"apns_token\":\"deadbeef00000000000000000000000000000000000000000000000000000001\",\"environment\":\"production\",\"critical_alerts_enabled\":true,\"live_activities_enabled\":false}" \
  "k8s-emerg-seed-device" "emergency device"
seed_request POST /api/templates \
  "{\"id\":\"${emerg_template_id}\",\"name\":\"Kind Emergency Push\",\"channel\":\"IosPush\",\"title_template\":\"[{{severity}}] {{title}}\",\"body_template\":\"{{summary}}\",\"max_length\":240}" \
  "k8s-emerg-seed-template" "emergency push template"
seed_request POST /api/escalation-paths \
  "{\"id\":\"${emerg_path_id}\",\"name\":\"Kind Emergency Path\",\"description\":\"Step 0 iOS push\",\"steps\":[{\"step_index\":0,\"delay_sec\":0,\"channel\":\"IosPush\",\"target_contact_ids\":[\"${emerg_contact_id}\"],\"target_group_ids\":[],\"template_id\":\"${emerg_template_id}\",\"on_delivery_error\":\"AdvanceImmediately\"}]}" \
  "k8s-emerg-seed-path" "emergency escalation path"
seed_request POST /api/routing-rules \
  "{\"id\":\"${emerg_rule_id}\",\"name\":\"Kind Emergency Catch-All\",\"priority\":1,\"enabled\":true,\"source_type\":\"\",\"conditions\":[],\"escalation_path_id\":\"${emerg_path_id}\",\"grace_window_sec\":0,\"requires_ack\":true,\"auto_resolve_on_clear\":false}" \
  "k8s-emerg-seed-rule" "emergency routing rule"

wait_for_contact_on_all "${emerg_contact_id}" 40 \
  || fail "emergency contact did not replicate to all 3 pods before quorum loss"
wait_for_rule_on_all "${emerg_rule_id}" 40 \
  || fail "emergency routing rule did not replicate to all 3 pods before quorum loss"
echo "[chaos] emergency routing/device fixture replicated to all 3 pods"

# ---------------------------------------------------------------------------
# K8s Quorum Loss (DEGRADED-MINORITY) Chaos: scale StatefulSet to 1
# ---------------------------------------------------------------------------
echo "[chaos] K8s quorum loss chaos: scaling StatefulSet to 1 replica"
k scale statefulset/triage --replicas=1
k rollout status statefulset/triage --timeout=120s
deadline=$((SECONDS + 120))
while (( SECONDS < deadline )); do
  if ! k get pod triage-1 >/dev/null 2>&1 && ! k get pod triage-2 >/dev/null 2>&1; then
    break
  fi
  sleep 2
done
if k get pod triage-1 >/dev/null 2>&1 || k get pod triage-2 >/dev/null 2>&1; then
  fail "triage-1/triage-2 did not terminate after scaling to 1"
fi

wait_for_mode triage-0 degraded_minority 40 \
  || fail "triage-0 did not enter degraded_minority mode while quorum was lost"
quorum_lost_flag="$(status_field triage-0 quorum_lost)"
[[ "${quorum_lost_flag}" == "true" ]] || fail "triage-0 quorum_lost=${quorum_lost_flag}, want true"

http_call triage-0 "${ADMIN_TOKEN}" GET /metrics
[[ "${HTTP_STATUS}" == "200" ]] || fail "GET /metrics on triage-0 returned HTTP ${HTTP_STATUS}"
if ! grep -Eq '^triage_raft_quorum_lost[[:space:]]+1(\.0+)?$' <<<"${HTTP_BODY}"; then
  fail "triage_raft_quorum_lost metric is not 1 on degraded triage-0"
fi
echo "[chaos] degraded-minority mode confirmed on triage-0"

http_call triage-0 "${ADMIN_TOKEN}" POST /api/contacts \
  '{"id":"k8s-degraded-write","name":"Degraded Write","role":"responder","phone":"+15550100","push_enabled":true,"sms_enabled":true,"is_external":false}' \
  "k8s-degraded-write-1"
[[ "${HTTP_STATUS}" == "503" ]] \
  || fail "config write during degraded minority returned HTTP ${HTTP_STATUS} (want 503): ${HTTP_BODY}"
echo "[chaos] CP protection verified: config write rejected with 503"

alert_name="ChaosEmergencyKind"
webhook_json="{\"version\":\"4\",\"groupKey\":\"chaos:${alert_name}\",\"status\":\"firing\",\"receiver\":\"triage\",\"groupLabels\":{\"alertname\":\"${alert_name}\"},\"commonLabels\":{\"alertname\":\"${alert_name}\",\"severity\":\"critical\"},\"commonAnnotations\":{\"summary\":\"Kind chaos emergency alert\"},\"externalURL\":\"http://alertmanager.example.com\",\"alerts\":[{\"status\":\"firing\",\"labels\":{\"alertname\":\"${alert_name}\",\"severity\":\"critical\"},\"annotations\":{\"summary\":\"Kind chaos emergency alert\"},\"startsAt\":\"2026-12-28T00:00:00Z\",\"endsAt\":\"\",\"generatorURL\":\"http://prometheus.example.com/graph\",\"fingerprint\":\"chaos-kind-emergency\"}]}"
http_call triage-0 "${WEBHOOK_TOKEN}" POST /webhooks/alertmanager "${webhook_json}"
[[ "${HTTP_STATUS}" == "202" ]] \
  || fail "critical webhook during degraded minority returned HTTP ${HTTP_STATUS} (want 202): ${HTTP_BODY}"
echo "[chaos] critical non-test webhook accepted with 202 during degraded minority"

sink_delivered=0
deadline=$((SECONDS + 40))
while (( SECONDS < deadline )); do
  stats="$(sink_stats 2>/dev/null || true)"
  if [[ -n "${stats}" ]] && python3 -c '
import json, sys
alert = sys.argv[1]
d = json.load(sys.stdin)
for rec in d.get("apns", []):
    body = rec.get("body") or {}
    if alert in json.dumps(body) and body.get("is_test") is not True:
        sys.exit(0)
sys.exit(1)
' "${alert_name}" <<<"${stats}"; then
    sink_delivered=1
    break
  fi
  sleep 2
done
[[ "${sink_delivered}" -eq 1 ]] \
  || fail "in-cluster mock sink did not record emergency APNs delivery for ${alert_name}"
echo "[chaos] AP emergency dispatch verified via in-cluster mock sink /stats"

echo "[chaos] scaling StatefulSet back to 3 replicas"
k scale statefulset/triage --replicas=3
k rollout status statefulset/triage --timeout=180s
wait_for_cluster_normal_all 120 || fail "cluster did not recover to normal mode after scaling back to 3"
wait_for_leader 120 >/dev/null || fail "no Raft leader after quorum recovery"
wait_for_contact_on_all "${contact_id}" 60 || fail "existing state lost after quorum recovery"

recovery_contact="k8s-post-recovery"
post_leader="$(wait_for_leader 60)"
post_follower=""
for pod in triage-0 triage-1 triage-2; do
  if [[ "${pod}" != "${post_leader}" ]]; then
    post_follower="${pod}"
    break
  fi
done
http_call "${post_follower}" "${ADMIN_TOKEN}" POST /api/contacts \
  "{\"id\":\"${recovery_contact}\",\"name\":\"Post Recovery Contact\",\"role\":\"responder\",\"phone\":\"+15550100\",\"push_enabled\":true,\"sms_enabled\":true,\"is_external\":false}" \
  "k8s-post-recovery-1"
if [[ "${HTTP_STATUS}" != "200" && "${HTTP_STATUS}" != "201" ]]; then
  fail "post-recovery follower write returned HTTP ${HTTP_STATUS}: ${HTTP_BODY}"
fi
wait_for_contact_on_all "${recovery_contact}" 40 || fail "post-recovery contact did not replicate to all pods"
echo "[chaos] quorum recovery verified: normal mode, leader elected, writes replicate"

echo "[chaos] all kind Kubernetes chaos checks passed"
