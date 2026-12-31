#!/usr/bin/env bash
set -u

# Non-interactive walk of docs/JUDGE_QUICKSTART.md steps 1-4.
# Requires only: curl and node (>= 18).
# Usage: SIGNET_URL=https://signet-web-pearl.vercel.app WASM_HASH=<64-hex> ./scripts/judge-quickstart.sh

SIGNET_URL="${SIGNET_URL:-https://signet-web-pearl.vercel.app}"
SIGNET_URL="${SIGNET_URL%/}"
WASM_HASH="${WASM_HASH:-a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e}"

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
  if node -e "const fs=require('fs'); const d=JSON.parse(fs.readFileSync(process.argv[1],'utf8')); if(!d || !d.attestations || !d.attestations.some((a) => a.signed)) process.exit(1);" "${tmp_body}" 2>/dev/null; then
    pass "step 2: signed result from the API" "${api_url}"
  else
    fail "step 2: signed result from the API" "${api_url}" "no signed result in the response"
  fi
elif [ "${api_status}" = "404" ] || [ "${api_status}" = "501" ]; then
  fail "step 2: signed result from the API" "${api_url}" "not available yet (HTTP ${api_status})"
else
  fail "step 2: signed result from the API" "${api_url}" "HTTP ${api_status}"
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

# Step 4: the signing transaction, read from Stellar rather than from Signet
tx_url="https://horizon-testnet.stellar.org/transactions/${TX_HASH:-06cf6a892cd95665cb19c931e75772e772c3414c542a2a68e3a4fdc30d1ef28f}"
if curl -sS --max-time 15 "${tx_url}" 2>/dev/null | grep -Eq '"successful": *true'; then
  pass "step 4: signature is on Stellar" "${tx_url}"
else
  fail "step 4: signature is on Stellar" "${tx_url}" "transaction not found or not successful"
fi

if [ "${failures}" -gt 0 ]; then
  exit 1
fi
exit 0
