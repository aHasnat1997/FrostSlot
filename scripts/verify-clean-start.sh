#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

API_URL="${API_URL:-http://127.0.0.1:5050}"
WEB_URL="${WEB_URL:-http://127.0.0.1:5173}"
NO_CACHE=0

if [ "${1:-}" = "--no-cache" ]; then
  NO_CACHE=1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

iso_now() {
  date -u +"%Y-%m-%dT%H:%M:%SZ"
}

iso_plus_24h() {
  date -u -d "+24 hours" +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null \
    || date -u -v+24H +"%Y-%m-%dT%H:%M:%SZ"
}

extract_json_string() {
  local file="$1"
  local key="$2"
  sed -n "s/.*\"${key}\":\"\([^\"]*\)\".*/\1/p" "$file" | head -n 1
}

echo "=== [1/4] Resetting Compose stack and volumes ==="
docker compose down -v --remove-orphans

echo "=== [2/4] Building and starting FrostSlot (waiting for api and web health) ==="
START_SEC="$(date +%s)"
if [ "$NO_CACHE" -eq 1 ]; then
  docker compose build --no-cache
  docker compose up -d
else
  docker compose up --build -d
fi

HEALTH_READY=0
for _ in $(seq 1 120); do
  if curl -fsS "${API_URL}/api/health" 2>/dev/null | grep -q '"status":"ok"' \
    && curl -fsS -o /dev/null "${WEB_URL}/" 2>/dev/null; then
    HEALTH_READY=1
    break
  fi
  sleep 1
done

END_SEC="$(date +%s)"
ELAPSED_SEC=$((END_SEC - START_SEC))
if [ "$HEALTH_READY" -ne 1 ]; then
  echo "FAIL: API (${API_URL}/api/health) and Web (${WEB_URL}/) did not become ready within 120s" >&2
  docker compose ps >&2
  exit 1
fi
MIGRATE_EXIT="$(docker inspect -f '{{.State.ExitCode}}' "$(docker compose ps -a -q migrate)" 2>/dev/null || echo missing)"
if [ "$MIGRATE_EXIT" != "0" ]; then
  echo "FAIL: migrate container exited with code ${MIGRATE_EXIT}" >&2
  docker compose logs migrate >&2
  exit 1
fi
echo "Stack healthy in ${ELAPSED_SEC}s"

echo "=== [3/4] Checking health endpoints ==="
HEALTH_BODY="$(curl -fsS "${API_URL}/api/health")"
echo "GET ${API_URL}/api/health -> ${HEALTH_BODY}"
case "$HEALTH_BODY" in
  *'"status":"ok"'*'"db":"ok"'*) ;;
  *)
    echo "FAIL: unexpected health payload" >&2
    exit 1
    ;;
esac

WEB_STATUS="$(curl -sS -o "$TMP_DIR/web.html" -w "%{http_code}" "${WEB_URL}/")"
echo "GET ${WEB_URL}/ -> HTTP ${WEB_STATUS}"
if [ "$WEB_STATUS" -ne 200 ]; then
  echo "FAIL: expected HTTP 200 from ${WEB_URL}/" >&2
  exit 1
fi
if ! grep -qiE "<!doctype html|<div id=\"root\"" "$TMP_DIR/web.html"; then
  echo "FAIL: web root response does not look like the console HTML" >&2
  exit 1
fi

echo "=== [4/4] Running smoke tests (booking, idempotent replay, Break TRK-03) ==="
NOW_ISO="$(iso_now)"
DELIVER_BY="$(iso_plus_24h)"
BOOKING_PAYLOAD="{\"originHub\":\"DHK\",\"destinationHub\":\"CTG\",\"zone\":\"CHILLED\",\"pallets\":1,\"deliverBy\":\"${DELIVER_BY}\",\"externalRef\":\"CLEAN-START-EXT-001\"}"

FIRST_STATUS="$(curl -sS -D "$TMP_DIR/b1.headers" -o "$TMP_DIR/b1.json" -w "%{http_code}" \
  -X POST "${API_URL}/api/bookings" \
  -H "Content-Type: application/json" \
  -H "X-Partner-Id: PARTNER-A" \
  -H "Idempotency-Key: clean-start-idem-001" \
  -d "$BOOKING_PAYLOAD")"
echo "POST /api/bookings (initial) -> HTTP ${FIRST_STATUS} $(cat "$TMP_DIR/b1.json")"
if [ "$FIRST_STATUS" -ne 201 ]; then
  echo "FAIL: expected 201 for initial booking, got ${FIRST_STATUS}" >&2
  exit 1
fi
FIRST_CODE="$(extract_json_string "$TMP_DIR/b1.json" "code")"
if [ -z "$FIRST_CODE" ]; then
  echo "FAIL: booking response missing shipment code" >&2
  exit 1
fi

REPLAY_STATUS="$(curl -sS -D "$TMP_DIR/b2.headers" -o "$TMP_DIR/b2.json" -w "%{http_code}" \
  -X POST "${API_URL}/api/bookings" \
  -H "Content-Type: application/json" \
  -H "X-Partner-Id: PARTNER-A" \
  -H "Idempotency-Key: clean-start-idem-001" \
  -d "$BOOKING_PAYLOAD")"
REPLAY_CODE="$(extract_json_string "$TMP_DIR/b2.json" "code")"
echo "POST /api/bookings (replay)  -> HTTP ${REPLAY_STATUS} $(cat "$TMP_DIR/b2.json")"
if [ "$REPLAY_STATUS" -ne 201 ]; then
  echo "FAIL: expected 201 for idempotent replay, got ${REPLAY_STATUS}" >&2
  exit 1
fi
if ! grep -qi "^x-idempotent-replay: true" "$TMP_DIR/b2.headers"; then
  echo "FAIL: missing X-Idempotent-Replay: true header on replay" >&2
  exit 1
fi
if [ "$REPLAY_CODE" != "$FIRST_CODE" ]; then
  echo "FAIL: replay code ${REPLAY_CODE} did not match initial code ${FIRST_CODE}" >&2
  exit 1
fi

ALERT_PAYLOAD="{\"eventId\":\"clean-start-break-trk03\",\"truckId\":\"TRK-03\",\"zone\":\"CHILLED\",\"type\":\"COOLING_FAILURE\",\"holdMinutes\":38,\"occurredAt\":\"${NOW_ISO}\"}"
ALERT_STATUS="$(curl -sS -o "$TMP_DIR/alert.json" -w "%{http_code}" \
  -X POST "${API_URL}/api/alerts" \
  -H "Content-Type: application/json" \
  -d "$ALERT_PAYLOAD")"
echo "POST /api/alerts (TRK-03)    -> HTTP ${ALERT_STATUS} $(cat "$TMP_DIR/alert.json")"
if [ "$ALERT_STATUS" -ne 202 ]; then
  echo "FAIL: expected 202 for cooling failure alert, got ${ALERT_STATUS}" >&2
  exit 1
fi

PLANS_READY=0
PLAN_START_MS="$(date +%s%3N)"
for _ in $(seq 1 40); do
  INC_STATUS="$(curl -sS -o "$TMP_DIR/inc.json" -w "%{http_code}" "${API_URL}/api/incidents/1")"
  if [ "$INC_STATUS" -eq 200 ] \
    && grep -q '"status":"AWAITING_APPROVAL"' "$TMP_DIR/inc.json" \
    && grep -q '"strategy":"FASTEST"' "$TMP_DIR/inc.json"; then
    PLANS_READY=1
    break
  fi
  sleep 0.25
done
PLAN_END_MS="$(date +%s%3N)"
PLAN_ELAPSED_MS=$((PLAN_END_MS - PLAN_START_MS))

if [ "$PLANS_READY" -ne 1 ]; then
  echo "FAIL: TRK-03 incident with rescue plans did not appear within 10s" >&2
  [ -f "$TMP_DIR/inc.json" ] && cat "$TMP_DIR/inc.json" >&2
  exit 1
fi

echo "PASS: Incident #1 AWAITING_APPROVAL with rescue plans in ${PLAN_ELAPSED_MS}ms"
echo "=== CLEAN-START VERIFICATION PASSED (stack healthy in ${ELAPSED_SEC}s, booking ${FIRST_CODE} replayed identically) ==="
