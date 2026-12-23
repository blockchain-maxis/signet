#!/usr/bin/env bash
# Tests for infra/deploy-attestation-registry.sh against a fake `stellar` on
# PATH that logs every invocation (and selected env vars without leaking
# secrets to script stdout/stderr). No network, no Rust toolchain.
#
#   bash infra/deploy-attestation-registry.test.sh
# The assertion helpers (said, logged, not) are only called through check "$@".
# shellcheck disable=SC2317
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

FAILS=0
fail() { echo "  ✗ $*" >&2; FAILS=$((FAILS + 1)); }
pass() { echo "  ✓ $*"; }

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

FAKE_IDENTITY_ID="CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN"
# Valid 56-character base32 shape (S + 55 [A-Z2-7]), obviously synthetic.
FAKE_SECRET="SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABCD"

# ── fake stellar ──────────────────────────────────────────────────────────
# One log line per call; arguments separated by a TAB so a value with spaces
# (the passphrase) stays one field.
mkdir -p "$WORK/bin"
cat > "$WORK/bin/stellar" <<'FAKE'
#!/usr/bin/env bash
set -euo pipefail
( IFS=$'\t'; printf '%s\n' "$*" ) >> "$FAKESTELLAR_LOG"

if [ -n "${FAKESTELLAR_ENV_LOG:-}" ]; then
  printf '%s %s\tSTELLAR_ACCOUNT=%s\tSTELLAR_SECRET_KEY=%s\tSTELLAR_CONFIG_HOME=%s\n' \
    "${1:-}" "${2:-}" \
    "${STELLAR_ACCOUNT:-}" \
    "${STELLAR_SECRET_KEY:-}" \
    "${STELLAR_CONFIG_HOME:-}" >> "$FAKESTELLAR_ENV_LOG"
fi

flag() { # value of --name in "$@"
  local name="$1"; shift
  while [ $# -gt 0 ]; do
    if [ "$1" = "$name" ]; then echo "$2"; return; fi
    shift
  done
}

case "$1 ${2:-}" in
  "keys add")
    [ -n "${STELLAR_SECRET_KEY:-}" ] || { echo "fake: missing STELLAR_SECRET_KEY" >&2; exit 1; }
    [ -n "${STELLAR_CONFIG_HOME:-}" ] || { echo "fake: missing STELLAR_CONFIG_HOME" >&2; exit 1; }
    ;;
  "keys address")
    echo "GDEPLOYERFAKEADDRESS"
    ;;
  "contract build")
    mkdir -p target/wasm32v1-none/release
    printf 'unoptimized-attestation-wasm-bytes' > target/wasm32v1-none/release/signet_attestation_registry.wasm
    ;;
  "contract optimize")
    out="$(flag --wasm-out "$@")"
    [ -n "$out" ] || { echo "fake: optimize without --wasm-out leaves --wasm alone" >&2; exit 0; }
    printf 'optimized-attestation-wasm' > "$out"
    ;;
  "contract deploy")
    wasm="$(flag --wasm "$@")"
    cp "$wasm" "$FAKESTELLAR_STATE/deployed.wasm"
    echo "CFAKECONTRACTID"
    ;;
  "contract invoke")
    if printf '%s\n' "$*" | grep -qF " -- initialize "; then
      if [ -n "${FAKESTELLAR_INVOKE_FAIL:-}" ]; then
        echo "error: transaction simulation failed" >&2
        exit 1
      fi
    elif printf '%s\n' "$*" | grep -qF " -- identity_registry"; then
      if [ -n "${FAKESTELLAR_READBACK_OVERRIDE:-}" ]; then
        printf '"%s"\n' "$FAKESTELLAR_READBACK_OVERRIDE"
      else
        printf '"%s"\n' "$FAKESTELLAR_EXPECTED_IDENTITY"
      fi
    else
      echo "fake: unexpected invoke args: $*" >&2
      exit 2
    fi
    ;;
  "contract fetch")
    out="$(flag --out-file "$@")"
    if [ -n "${FAKESTELLAR_FETCH_TAMPER:-}" ]; then
      printf 'something-else' > "$out"
    else
      cp "$FAKESTELLAR_STATE/deployed.wasm" "$out"
    fi
    ;;
  *) echo "fake: unsupported invocation: $*" >&2; exit 2 ;;
esac
FAKE
chmod +x "$WORK/bin/stellar"

# Run the script from a throwaway copy of the repo layout so the fake build
# never writes into the real packages/contracts/target.
run_case() { # name, then env assignments; sets CASE_DIR, OUT, STATUS
  local name="$1"; shift
  CASE_DIR="$WORK/$name"
  mkdir -p "$CASE_DIR/infra" "$CASE_DIR/packages/contracts" "$CASE_DIR/state"
  cp "$HERE/deploy-attestation-registry.sh" "$CASE_DIR/infra/"
  : > "$CASE_DIR/stellar.log"
  : > "$CASE_DIR/env.log"
  set +e
  OUT="$(env -u ATTESTATION_DEPLOYER_SECRET -u STELLAR_ACCOUNT -u IDENTITY_REGISTRY_ID \
    -u NETWORK -u RPC_URL -u NETWORK_PASSPHRASE \
    PATH="$WORK/bin:$PATH" \
    FAKESTELLAR_LOG="$CASE_DIR/stellar.log" \
    FAKESTELLAR_ENV_LOG="$CASE_DIR/env.log" \
    FAKESTELLAR_STATE="$CASE_DIR/state" \
    FAKESTELLAR_EXPECTED_IDENTITY="$FAKE_IDENTITY_ID" \
    "$@" bash "$CASE_DIR/infra/deploy-attestation-registry.sh" 2>&1)"
  STATUS=$?
  set -e
}

run_case_with_args() { # name, script-arg
  local name="$1"; shift
  CASE_DIR="$WORK/$name"
  mkdir -p "$CASE_DIR/infra" "$CASE_DIR/packages/contracts" "$CASE_DIR/state"
  cp "$HERE/deploy-attestation-registry.sh" "$CASE_DIR/infra/"
  : > "$CASE_DIR/stellar.log"
  : > "$CASE_DIR/env.log"
  set +e
  OUT="$(env -u ATTESTATION_DEPLOYER_SECRET -u STELLAR_ACCOUNT -u IDENTITY_REGISTRY_ID \
    PATH="$WORK/bin:$PATH" \
    FAKESTELLAR_LOG="$CASE_DIR/stellar.log" \
    FAKESTELLAR_ENV_LOG="$CASE_DIR/env.log" \
    FAKESTELLAR_STATE="$CASE_DIR/state" \
    FAKESTELLAR_EXPECTED_IDENTITY="$FAKE_IDENTITY_ID" \
    IDENTITY_REGISTRY_ID="$FAKE_IDENTITY_ID" \
    bash "$CASE_DIR/infra/deploy-attestation-registry.sh" "$@" 2>&1)"
  STATUS=$?
  set -e
}

TAB=$'\t'
assert_network_flags() { # log, rpc, passphrase; sets CALLS
  local log="$1" rpc="$2" pass="$3" line
  CALLS=0
  while IFS= read -r line; do
    case "$line" in
      "contract${TAB}deploy"*|"contract${TAB}invoke"*|"contract${TAB}fetch"*) ;;
      *) continue ;;
    esac
    CALLS=$((CALLS + 1))
    case "$TAB$line$TAB" in
      *"$TAB--rpc-url$TAB$rpc$TAB"*) ;;
      *) fail "network call without --rpc-url $rpc: ${line//$TAB/ }" ;;
    esac
    case "$TAB$line$TAB" in
      *"$TAB--network-passphrase$TAB$pass$TAB"*) ;;
      *) fail "network call without --network-passphrase '$pass': ${line//$TAB/ }" ;;
    esac
    case "$TAB$line$TAB" in
      *"$TAB--network$TAB"*) fail "network call still uses the --network alias: ${line//$TAB/ }" ;;
    esac
  done < "$log"
  [ "$CALLS" -gt 0 ] || fail "no network calls were logged"
}

check() {
  local what="$1"; shift
  if "$@"; then pass "$what"; else fail "$what"; echo "$OUT" >&2; fi
}
said() { grep -qF -- "$1" <<< "$OUT"; }
logged() { grep -q "^contract${TAB}$1" "$CASE_DIR/stellar.log"; }
not() { ! "$@"; }

# ── 1. rejects positional arguments ───────────────────────────────────────
echo "positional arguments rejected"
run_case_with_args args "$FAKE_SECRET"
check "exits non-zero on args (got $STATUS)" test "$STATUS" -ne 0
check "explains env-only inputs" said "environment variables only"
check "does not leak argument value" not said "$FAKE_SECRET"
check "calls stellar zero times" test ! -s "$CASE_DIR/stellar.log"

# ── 2. missing IDENTITY_REGISTRY_ID ───────────────────────────────────────
echo "missing IDENTITY_REGISTRY_ID"
run_case no-id NETWORK=testnet STELLAR_ACCOUNT=deployer
check "exits 1 without IDENTITY_REGISTRY_ID (got $STATUS)" test "$STATUS" -eq 1
check "points to docs/REGISTRY_INTEGRATION.md" said "docs/REGISTRY_INTEGRATION.md"
check "calls stellar zero times before deploy" test ! -s "$CASE_DIR/stellar.log"

# ── 3. refuses NETWORK=mainnet ────────────────────────────────────────────
echo "mainnet refused"
run_case mainnet NETWORK=mainnet STELLAR_ACCOUNT=deployer IDENTITY_REGISTRY_ID="$FAKE_IDENTITY_ID"
check "exits non-zero on mainnet (got $STATUS)" test "$STATUS" -ne 0
check "points to docs/DEPLOYMENT.md §10" said "docs/DEPLOYMENT.md §10"
check "calls stellar zero times on mainnet" test ! -s "$CASE_DIR/stellar.log"

# ── 4. rejects both ATTESTATION_DEPLOYER_SECRET and STELLAR_ACCOUNT ───────
echo "conflicting signer env vars"
run_case both-signers NETWORK=testnet STELLAR_ACCOUNT=deployer ATTESTATION_DEPLOYER_SECRET="$FAKE_SECRET" IDENTITY_REGISTRY_ID="$FAKE_IDENTITY_ID"
check "exits non-zero when both set (got $STATUS)" test "$STATUS" -ne 0
check "never echoes secret" not said "$FAKE_SECRET"
check "calls stellar zero times" test ! -s "$CASE_DIR/stellar.log"

# ── 5. testnet happy path with STELLAR_ACCOUNT ────────────────────────────
echo "testnet deploy (STELLAR_ACCOUNT)"
run_case ok-account NETWORK=testnet STELLAR_ACCOUNT=deployer IDENTITY_REGISTRY_ID="$FAKE_IDENTITY_ID"
check "exits 0 (got $STATUS)" test "$STATUS" -eq 0

assert_network_flags "$CASE_DIR/stellar.log" \
  "https://soroban-testnet.stellar.org" "Test SDF Network ; September 2015"
check "deploy, initialize, fetch, and read-back all carry explicit network flags ($CALLS calls)" \
  test "$CALLS" -eq 4

opt="$CASE_DIR/packages/contracts/target/wasm32v1-none/release/signet_attestation_registry.optimized.wasm"
deploy_line="$(grep "^contract${TAB}deploy" "$CASE_DIR/stellar.log" || true)"
case "$TAB$deploy_line$TAB" in
  *"$TAB--wasm$TAB$opt$TAB"*) pass "deploys the optimized file" ;;
  *) fail "deploy did not use $opt: ${deploy_line//$TAB/ }" ;;
esac

init_line="$(grep "^contract${TAB}invoke.*initialize" "$CASE_DIR/stellar.log" || true)"
case "$TAB$init_line$TAB" in
  *"$TAB--admin${TAB}GDEPLOYERFAKEADDRESS${TAB}--identity_registry$TAB$FAKE_IDENTITY_ID$TAB"*)
    pass "initialize gets both --admin and --identity_registry"
    ;;
  *) fail "initialize missing expected addresses: ${init_line//$TAB/ }" ;;
esac

readback_line="$(grep "^contract${TAB}invoke.*identity_registry" "$CASE_DIR/stellar.log" | grep -v "initialize" || true)"
case "$TAB$readback_line$TAB" in
  *"$TAB--send=no$TAB"*) pass "read-back simulates with --send=no" ;;
  *) fail "read-back did not pass --send=no: ${readback_line//$TAB/ }" ;;
esac

want="$(sha256_of "$opt")"
check "prints the optimized file's sha256 ($want)" said "wasm sha256: $want"
check "prints ATTESTATION_REGISTRY_ID" said "ATTESTATION_REGISTRY_ID=CFAKECONTRACTID"

# ── 6. testnet happy path with ATTESTATION_DEPLOYER_SECRET ────────────────
echo "testnet deploy (ATTESTATION_DEPLOYER_SECRET)"
run_case ok-secret NETWORK=testnet ATTESTATION_DEPLOYER_SECRET="$FAKE_SECRET" IDENTITY_REGISTRY_ID="$FAKE_IDENTITY_ID"
check "exits 0 (got $STATUS)" test "$STATUS" -eq 0
assert_network_flags "$CASE_DIR/stellar.log" \
  "https://soroban-testnet.stellar.org" "Test SDF Network ; September 2015"
check "secret never appears in stdout or stderr" not said "$FAKE_SECRET"
check "secret never appears on any CLI argv" not grep -qF "$FAKE_SECRET" "$CASE_DIR/stellar.log"
check "secret passed to deploy via STELLAR_ACCOUNT env" grep -qF "contract deploy${TAB}STELLAR_ACCOUNT=$FAKE_SECRET" "$CASE_DIR/env.log"
check "secret passed to keys add via STELLAR_SECRET_KEY env" grep -qF "STELLAR_SECRET_KEY=$FAKE_SECRET" "$CASE_DIR/env.log"
check "prints ATTESTATION_REGISTRY_ID" said "ATTESTATION_REGISTRY_ID=CFAKECONTRACTID"

# ── 7. initialize failure after deploy ────────────────────────────────────
echo "initialize failure"
run_case initfail NETWORK=testnet ATTESTATION_DEPLOYER_SECRET="$FAKE_SECRET" IDENTITY_REGISTRY_ID="$FAKE_IDENTITY_ID" FAKESTELLAR_INVOKE_FAIL=1
check "exits non-zero (got $STATUS)" test "$STATUS" -ne 0
check "prints the not-initialized warning" said "DEPLOYED BUT NOT INITIALIZED"
check "warning names the contract id" said "CONTRACT CFAKECONTRACTID"
check "warning never echoes the secret" not said "$FAKE_SECRET"
check "retry command includes both addresses" said "--admin GDEPLOYERFAKEADDRESS --identity_registry $FAKE_IDENTITY_ID"
check "does not go on to fetch" not logged fetch

# ── 8. on-chain wasm hash mismatch ────────────────────────────────────────
echo "on-chain hash mismatch"
run_case tamper NETWORK=testnet STELLAR_ACCOUNT=deployer IDENTITY_REGISTRY_ID="$FAKE_IDENTITY_ID" FAKESTELLAR_FETCH_TAMPER=1
check "exits non-zero (got $STATUS)" test "$STATUS" -ne 0
check "reports the mismatch" said "on-chain wasm for CFAKECONTRACTID has sha256"
check "does not print success" not said "Deployed and initialized"

# ── 9. wrong identity_registry read-back ──────────────────────────────────
echo "wrong identity_registry read-back"
run_case bad-readback NETWORK=testnet STELLAR_ACCOUNT=deployer IDENTITY_REGISTRY_ID="$FAKE_IDENTITY_ID" FAKESTELLAR_READBACK_OVERRIDE="CWRONGIDENTITYID"
check "exits non-zero (got $STATUS)" test "$STATUS" -ne 0
check "reports the mismatch" said "returned 'CWRONGIDENTITYID', expected '$FAKE_IDENTITY_ID'"
check "does not print success" not said "Deployed and initialized"

echo
if [ "$FAILS" -gt 0 ]; then
  echo "✗ $FAILS assertion(s) failed" >&2
  exit 1
fi
echo "✅ deploy-attestation-registry.sh tests passed"
