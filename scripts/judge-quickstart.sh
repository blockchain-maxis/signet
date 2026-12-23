#!/usr/bin/env bash
set -u

# Non-interactive walk of docs/JUDGE_QUICKSTART.md steps 1-4.
# Requires only: curl, node (>= 18), and npx.
# Usage: SIGNET_URL=https://signet-web-pearl.vercel.app WASM_HASH=<64-hex> ./scripts/judge-quickstart.sh

SIGNET_URL="${SIGNET_URL:-https://signet-web-pearl.vercel.app}"
SIGNET_URL="${SIGNET_URL%/}"
WASM_HASH="${WASM_HASH:-0000000000000000000000000000000000000000000000000000000000000000}"

failures=0

pass() {
  printf 'PASS  %s (%s)\n' "$1" "$2"
}

fail() {
  printf 'FAIL  %s (%s): %s\n' "$1" "$2" "$3"
  failures=$((failures + 1))
}

# Step 1: /verify page
verify_url="${SIGNET_URL}/verify"
status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 "${verify_url}" 2>/dev/null || echo '000')"
if [ "${status}" = "200" ]; then
  pass "step 1: /verify page" "${verify_url}"
elif [ "${status}" = "404" ]; then
  fail "step 1: /verify page" "${verify_url}" "not available yet (HTTP 404)"
else
  fail "step 1: /verify page" "${verify_url}" "HTTP ${status}"
fi

# Step 2: GET /api/v1/verify/{wasm_hash}
api_url="${SIGNET_URL}/api/v1/verify/${WASM_HASH}"
tmp_body="$(mktemp)"
api_status="$(curl -sS -o "${tmp_body}" -w '%{http_code}' --max-time 15 "${api_url}" 2>/dev/null || echo '000')"
if [ "${api_status}" = "200" ]; then
  if node -e "const fs=require('fs'); const d=JSON.parse(fs.readFileSync(process.argv[1],'utf8')); if(!d) process.exit(1);" "${tmp_body}" 2>/dev/null; then
    pass "step 2: verify API JSON" "${api_url}"
  else
    fail "step 2: verify API JSON" "${api_url}" "response was not valid JSON"
  fi
elif [ "${api_status}" = "404" ] || [ "${api_status}" = "501" ]; then
  fail "step 2: verify API JSON" "${api_url}" "not available yet (HTTP ${api_status})"
else
  fail "step 2: verify API JSON" "${api_url}" "HTTP ${api_status}"
fi
rm -f "${tmp_body}"

# Step 3: /api/health reachability for independent verification note
health_url="${SIGNET_URL}/api/health"
health_status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 "${health_url}" 2>/dev/null || echo '000')"
if [ "${health_status}" = "200" ]; then
  pass "step 3: site health check" "${health_url}"
else
  fail "step 3: site health check" "${health_url}" "HTTP ${health_status}"
fi

# Step 4: npx @signet/cli sandbox doctor
if command -v npx >/dev/null 2>&1; then
  if npx --yes @signet/cli sandbox doctor >/dev/null 2>&1; then
    pass "step 4: @signet/cli sandbox doctor" "npx @signet/cli sandbox doctor"
  else
    fail "step 4: @signet/cli sandbox doctor" "npx @signet/cli sandbox doctor" "not available yet or returned non-zero"
  fi
else
  fail "step 4: @signet/cli sandbox doctor" "npx" "npx not found"
fi

if [ "${failures}" -gt 0 ]; then
  exit 1
fi
exit 0
