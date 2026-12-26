# Judge Quickstart

This guide lets you check Signet from scratch in about ten minutes. You only need a browser, `curl`, Node 18+, and `npx`.

## 1. Check a contract in the browser

Open `/verify` on Signet (`https://signet-web-pearl.vercel.app/verify`), paste a Stellar contract ID (`C…`), a 64-character WASM hash, or a Stellar Expert link, and read the verdict page.

- What it shows: whether the live bytecode was rebuilt from source and matched, built by a GitHub workflow, submitted out of band, mismatched, or not yet checked.
- What it does not mean: matching source shows where the code came from, not that the code is safe or audited.

## 2. Read the same verdict as JSON

Replace `{wasm_hash}` with the 64-character lowercase hex hash shown on the verdict page:

```bash
SIGNET_URL="${SIGNET_URL:-https://signet-web-pearl.vercel.app}"
curl -sS "${SIGNET_URL}/api/v1/verify/{wasm_hash}"
```

The response includes the overall `status`, every signed attestation, `queriedVerifiers`, `failedVerifiers`, and machine-readable `unverifiedReasons`. Unsigned reports never set `status`.

## 3. Check a signature yourself

Every signed verdict corresponds to an on-chain attestation transaction you can inspect independently:

1. Open the attestation transaction link from the verdict page on a Stellar block explorer.
2. Query the attestation registry directly from the command line:

```bash
stellar contract invoke \
  --id TBD (maintainer) \
  --network testnet \
  --source-account <your-key> \
  --send=no \
  -- \
  get \
  --wasm_hash TBD (maintainer)
```

_(Matches the "Check this yourself" command shown on the verdict page; exact contract ID and sample WASM hash are filled in by the maintainer after deployment and attestation and verified by `scripts/check-claims.mjs --release`.)_

## 4. Try the upgrade check

Check your environment and walk through a local contract upgrade check against live state:

```bash
npx @signet/cli sandbox doctor
```

Then follow the walkthrough in [SANDBOX.md](SANDBOX.md) to fork a contract, run `signet dev`, and compare the live contract with a local build.

## On-chain references

| Reference                            | Claim ID               | Value              |
| ------------------------------------ | ---------------------- | ------------------ |
| Identity registry contract           | `identity-registry`    | `TBD (maintainer)` |
| Attestation registry contract        | `attestation-registry` | `TBD (maintainer)` |
| Attestation transaction (verifier 1) | `attestation-tx-1`     | `TBD (maintainer)` |
| Attestation transaction (verifier 2) | `attestation-tx-2`     | `TBD (maintainer)` |
| Demo contract 1                      | `demo-contract-1`      | `TBD (maintainer)` |
| Demo contract 2                      | `demo-contract-2`      | `TBD (maintainer)` |

## Built during Full Orbit

To list commits added since the hackathon baseline tag:

```bash
git log --oneline full-orbit-baseline..HEAD
```

## Run your own verifier

See `docs/VERIFIER.md` (added by #1160) for instructions on running an independent verifier.
