#!/usr/bin/env bash
# Deploy + initialize the Signet Attestation Registry to a Stellar network.
#
# Usage (inputs from environment only — never pass secrets as arguments):
#   IDENTITY_REGISTRY_ID=C... STELLAR_ACCOUNT=<deployer-key-name> NETWORK=testnet \
#     ./infra/deploy-attestation-registry.sh
#
#   IDENTITY_REGISTRY_ID=C... ATTESTATION_DEPLOYER_SECRET=S... NETWORK=testnet \
#     ./infra/deploy-attestation-registry.sh
#
# Environment:
#   ATTESTATION_DEPLOYER_SECRET  deployer secret key (S…, 56 chars). Mutually
#                                exclusive with STELLAR_ACCOUNT. Passed to
#                                stellar-cli via environment variables only
#                                (STELLAR_SECRET_KEY / STELLAR_ACCOUNT), never
#                                on argv and never echoed.
#   STELLAR_ACCOUNT              stellar CLI identity name that signs the deploy
#                                (default: deployer when neither env var is set).
#   IDENTITY_REGISTRY_ID         deployed Signet Identity Registry contract id
#                                (required, no default — see
#                                docs/REGISTRY_INTEGRATION.md §1).
#   NETWORK                      testnet | <other> (default: testnet). Mainnet
#                                is refused until the audit gate is cleared
#                                (docs/DEPLOYMENT.md §10).
#   RPC_URL                      Soroban RPC endpoint. Default for testnet:
#                                https://soroban-testnet.stellar.org. Required
#                                for any other network.
#   NETWORK_PASSPHRASE           network passphrase. Default for testnet;
#                                required for any other network.
#
# Every network call passes --rpc-url and --network-passphrase explicitly
# rather than `--network "$NETWORK"`: on stellar CLI 25.2.0 the alias fails
# with "rpc-url is used but network passphrase is missing"
# (docs/TROUBLESHOOTING.md §1).
#
# On stellar-cli 25.2.0:
#   - `config::Args.source_account` has `visible_alias = "source",
#     env = "STELLAR_ACCOUNT"` and accepts a secret key (S…) via that env var,
#     so omitting `--source` keeps the secret out of `ps`.
#   - `stellar keys add <name> --secret-key` reads `STELLAR_SECRET_KEY` from
#     the environment (used with a temporary `STELLAR_CONFIG_HOME` only to
#     derive the deployer's public G… address without putting the secret on
#     argv or modifying the caller's saved stellar CLI config).
#
# Prints the contract id, the sha256 of the deployed wasm (verified against the
# code fetched back from the network), and `ATTESTATION_REGISTRY_ID=<id>`.
set -euo pipefail

usage() {
  cat >&2 <<'USAGE'
Usage (environment variables only — no positional arguments):
  IDENTITY_REGISTRY_ID=C... STELLAR_ACCOUNT=<identity> NETWORK=testnet \
    ./infra/deploy-attestation-registry.sh
  IDENTITY_REGISTRY_ID=C... ATTESTATION_DEPLOYER_SECRET=S... NETWORK=testnet \
    ./infra/deploy-attestation-registry.sh

IDENTITY_REGISTRY_ID is required (no default).
See docs/REGISTRY_INTEGRATION.md §1 for the current testnet Identity Registry id.
USAGE
}

if [ "$#" -gt 0 ]; then
  echo "✗ This script accepts inputs from environment variables only, not arguments." >&2
  usage
  exit 1
fi

NETWORK="${NETWORK:-testnet}"
IDENTITY_REGISTRY_ID="${IDENTITY_REGISTRY_ID:-}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONTRACTS="$ROOT/packages/contracts"
WASM="$CONTRACTS/target/wasm32v1-none/release/signet_attestation_registry.wasm"
WASM_OPT="${WASM%.wasm}.optimized.wasm"

if [ "$NETWORK" = "mainnet" ]; then
  echo "✗ Refusing to deploy the attestation registry to mainnet." >&2
  echo "  Mainnet deployment requires clearing the audit and multisig gates first" >&2
  echo "  (see docs/DEPLOYMENT.md §10)." >&2
  exit 1
fi

case "$NETWORK" in
  testnet)
    RPC_URL="${RPC_URL:-https://soroban-testnet.stellar.org}"
    NETWORK_PASSPHRASE="${NETWORK_PASSPHRASE:-Test SDF Network ; September 2015}"
    ;;
  *)
    RPC_URL="${RPC_URL:-}"
    NETWORK_PASSPHRASE="${NETWORK_PASSPHRASE:-}"
    ;;
esac

if [ -z "$RPC_URL" ]; then
  echo "✗ RPC_URL is not set and NETWORK=$NETWORK has no default." >&2
  exit 1
fi
if [ -z "$NETWORK_PASSPHRASE" ]; then
  echo "✗ NETWORK_PASSPHRASE is not set and NETWORK=$NETWORK has no default." >&2
  exit 1
fi

if [ -z "$IDENTITY_REGISTRY_ID" ]; then
  echo "✗ IDENTITY_REGISTRY_ID is required (no default)." >&2
  echo "  See docs/REGISTRY_INTEGRATION.md §1 for the current testnet Identity Registry id." >&2
  exit 1
fi

if [ -n "${ATTESTATION_DEPLOYER_SECRET:-}" ] && [ -n "${STELLAR_ACCOUNT:-}" ]; then
  echo "✗ Set either ATTESTATION_DEPLOYER_SECRET or STELLAR_ACCOUNT, not both." >&2
  exit 1
fi

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

NET_ARGS=(--rpc-url "$RPC_URL" --network-passphrase "$NETWORK_PASSPHRASE")

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

if [ -n "${ATTESTATION_DEPLOYER_SECRET:-}" ]; then
  # Check format without ever echoing the value.
  case "$ATTESTATION_DEPLOYER_SECRET" in
    S*)
      if [ "${#ATTESTATION_DEPLOYER_SECRET}" -ne 56 ] || [[ ! "$ATTESTATION_DEPLOYER_SECRET" =~ ^S[A-Z2-7]{55}$ ]]; then
        echo "✗ ATTESTATION_DEPLOYER_SECRET must be a 56-character Stellar secret key (S…)." >&2
        exit 1
      fi
      ;;
    *)
      echo "✗ ATTESTATION_DEPLOYER_SECRET must start with 'S' (a Stellar secret key)." >&2
      exit 1
      ;;
  esac

  # Derive the public address using a throwaway STELLAR_CONFIG_HOME so the
  # secret never touches argv (ps) or the user's real CLI config.
  TMP_CONFIG="$WORK_DIR/stellar-config"
  mkdir -p "$TMP_CONFIG"
  chmod 700 "$TMP_CONFIG"
  TMP_ALIAS="attestation-deployer"
  STELLAR_CONFIG_HOME="$TMP_CONFIG" \
    STELLAR_SECRET_KEY="$ATTESTATION_DEPLOYER_SECRET" \
    stellar keys add "$TMP_ALIAS" --secret-key --overwrite >/dev/null
  DEPLOYER_ADDRESS="$(STELLAR_CONFIG_HOME="$TMP_CONFIG" stellar keys address "$TMP_ALIAS")"

  # Hand the secret to contract deploy/invoke through STELLAR_ACCOUNT (omit
  # --source from argv so it never shows in ps).
  export STELLAR_ACCOUNT="$ATTESTATION_DEPLOYER_SECRET"
  SOURCE_ARGS=()
  DEPLOYER_LABEL="$DEPLOYER_ADDRESS (via ATTESTATION_DEPLOYER_SECRET)"
  RETRY_SOURCE_HINT="--source <identity-or-set-STELLAR_ACCOUNT>"
else
  ACCOUNT="${STELLAR_ACCOUNT:-deployer}"
  DEPLOYER_ADDRESS="$(stellar keys address "$ACCOUNT")"
  SOURCE_ARGS=(--source "$ACCOUNT")
  DEPLOYER_LABEL="'$ACCOUNT' ($DEPLOYER_ADDRESS)"
  RETRY_SOURCE_HINT="$(printf -- '--source %q' "$ACCOUNT")"
fi

ADMIN="$DEPLOYER_ADDRESS"

echo "→ Building wasm (release)…"
( cd "$CONTRACTS" && stellar contract build )

if [ ! -f "$WASM" ]; then
  echo "✗ build did not produce $WASM" >&2
  exit 1
fi

# `optimize` writes a separate file and leaves $WASM untouched, so name the
# output explicitly and deploy that. Remove any stale file first so a failed
# optimize cannot be masked by an earlier run.
echo "→ Optimizing…"
rm -f "$WASM_OPT"
stellar contract optimize --wasm "$WASM" --wasm-out "$WASM_OPT"
if [ ! -s "$WASM_OPT" ]; then
  echo "✗ stellar contract optimize did not write $WASM_OPT" >&2
  exit 1
fi
echo "   $(wc -c < "$WASM" | tr -d ' ') bytes → $(wc -c < "$WASM_OPT" | tr -d ' ') bytes"

WASM_SHA256="$(sha256_of "$WASM_OPT")"
echo "   wasm sha256: $WASM_SHA256"

echo "→ Deploying to $NETWORK ($RPC_URL) as $DEPLOYER_LABEL…"
CONTRACT_ID="$(stellar contract deploy \
  --wasm "$WASM_OPT" \
  ${SOURCE_ARGS[@]+"${SOURCE_ARGS[@]}"} \
  "${NET_ARGS[@]}")"
CONTRACT_ID="$(printf '%s' "$CONTRACT_ID" | tr -d '\r\n')"
if [ -z "$CONTRACT_ID" ]; then
  echo "✗ stellar contract deploy returned an empty contract id" >&2
  exit 1
fi
echo "   contract id: $CONTRACT_ID"

# Initialize immediately. The window between deploy and initialize is the one
# an attacker would race for; `admin.require_auth()` closes it, and running
# initialize before fetch keeps that window as short as possible.
echo "→ initialize(admin=$ADMIN, identity_registry=$IDENTITY_REGISTRY_ID)…"
if ! stellar contract invoke \
  --id "$CONTRACT_ID" \
  ${SOURCE_ARGS[@]+"${SOURCE_ARGS[@]}"} \
  "${NET_ARGS[@]}" \
  -- initialize --admin "$ADMIN" --identity_registry "$IDENTITY_REGISTRY_ID"; then
  {
    echo
    echo "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!"
    echo "!!  CONTRACT $CONTRACT_ID"
    echo "!!  WAS DEPLOYED BUT NOT INITIALIZED."
    echo "!!  Whoever calls initialize first becomes its admin. Retry NOW:"
    echo "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!"
    echo
    printf '  stellar contract invoke --id %q %s --rpc-url %q --network-passphrase %q -- initialize --admin %q --identity_registry %q\n' \
      "$CONTRACT_ID" "$RETRY_SOURCE_HINT" "$RPC_URL" "$NETWORK_PASSPHRASE" "$ADMIN" "$IDENTITY_REGISTRY_ID"
    echo
    echo "  If someone else initialized it first, abandon this contract id and deploy again."
  } >&2
  exit 1
fi

# Verify that the on-chain wasm matches the optimized file we deployed.
echo "→ Verifying on-chain wasm…"
stellar contract fetch \
  --id "$CONTRACT_ID" \
  --out-file "$WORK_DIR/onchain.wasm" \
  "${NET_ARGS[@]}"
ONCHAIN_SHA256="$(sha256_of "$WORK_DIR/onchain.wasm")"
if [ "$ONCHAIN_SHA256" != "$WASM_SHA256" ]; then
  echo "✗ on-chain wasm for $CONTRACT_ID has sha256 $ONCHAIN_SHA256," >&2
  echo "  but the deployed file $WASM_OPT has sha256 $WASM_SHA256." >&2
  echo "  Do not publish this contract id." >&2
  exit 1
fi
echo "   on-chain sha256 matches"

# Simulate identity_registry() and verify it matches the configured id.
echo "→ Verifying identity_registry read-back…"
READBACK_RAW="$(stellar contract invoke \
  --id "$CONTRACT_ID" \
  --send=no \
  ${SOURCE_ARGS[@]+"${SOURCE_ARGS[@]}"} \
  "${NET_ARGS[@]}" \
  -- identity_registry)"
READBACK="$(printf '%s' "$READBACK_RAW" | tr -d '"\r\n[:space:]')"
if [ "$READBACK" != "$IDENTITY_REGISTRY_ID" ]; then
  echo "✗ identity_registry() returned '$READBACK', expected '$IDENTITY_REGISTRY_ID'." >&2
  echo "  Do not publish this contract id." >&2
  exit 1
fi
echo "   identity_registry read-back matches ($READBACK)"

echo
echo "✅ Deployed and initialized."
echo "   contract id: $CONTRACT_ID"
echo "   wasm sha256: $WASM_SHA256"
echo "   Set this env var:"
echo "   ATTESTATION_REGISTRY_ID=$CONTRACT_ID"
