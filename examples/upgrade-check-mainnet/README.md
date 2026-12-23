# Mainnet Upgrade Check Walkthrough

_(Draft — blocked on `#1195` `signet sandbox upgrade-check` and `#1196` `signet sandbox report`. `#1190` protocol 30 lane is already closed.)_

Before deploying a contract upgrade, Signet lets you replay what real users actually did with the live contract against your new WASM build. This walkthrough demonstrates a breaking change and a harmless internal refactor against a real open-source mainnet contract, pinned at a specific ledger so anyone can reproduce it offline with `signet sandbox replay`.

## What the bundles contain

Public chain state only — no overrides. Each committed bundle is kept under 5 MB.

## Command reference (finalized once `#1195` and `#1196` merge)

```bash
# 1. Clone the selected mainnet contract at the pinned commit/tag
# git clone <repo> && git checkout <pinned-commit>

# 2. Apply breaking.patch or harmless.patch and build
stellar contract build

# 3. Check the upgrade against recent real mainnet traffic
signet sandbox upgrade-check <CONTRACT_ID> \
  --network mainnet \
  --rpc-url "$MAINNET_RPC_URL" \
  --wasm target/wasm32v1-none/release/<contract>.wasm \
  --recent 50 \
  -o upgrade.json

# 4. Render the plain-words upgrade report
signet sandbox report upgrade.json

# 5. Replay offline (expected exits: breaking=10, harmless=0)
signet sandbox replay examples/upgrade-check-mainnet/breaking.upgrade.json
signet sandbox replay examples/upgrade-check-mainnet/harmless.upgrade.json
```

## Remaining before ready-for-review

- Select the mainnet contract (e.g., Soroswap router or Blend pool) and confirm its published deployment address, commit/tag, WASM SHA-256 comparison, and license.
- Commit `breaking.patch`, `harmless.patch`, `breaking.upgrade.json` (exits `10` offline), and `harmless.upgrade.json` (exits `0` offline), each under 5 MB.
- Add both bundles to CI's cross-platform bundle replay and add the verbatim `signet sandbox report` headlines with a golden check.
