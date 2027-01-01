# Mainnet Upgrade Check Walkthrough

Before deploying a contract upgrade, Signet lets you replay what real users actually did with the live contract against your new WASM build.

We replayed 25 real mainnet `submit` transactions sent by 21 different Stellar accounts against Blend's live **FixedV2** lending pool (`CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD`, ledgers `66284203`–`66294007`). We tested two small edits to Blend's `v2.0.0` pool source (`c19abee5b9be4f49e0cda9057e87d343e5dcc095`, MIT-licensed):

- **A realistic breaking change ([breaking.patch](./breaking.patch), pinned at ledger `66295086`):** renumbers `PoolError::InvalidBTokenBurnAmount` from `1217` to `1225` in `pool/src/errors.rs` and switches interest-accrual rounding in `pool/src/pool/interest.rs` from `fixed_mul_ceil` to `fixed_mul_floor`.
  - `signet sandbox upgrade-check` **fails with exit `10`** (`report.result: "failed"`): the interface check flags `error-renumbered errors.PoolError.InvalidBTokenBurnAmount` as breaking, and 23 of the 25 replayed mainnet calls diverge between the deployed build (A) and the candidate build (B) — 13 succeeding calls write a lower accrued USDC debt rate (`d_rate`: `1263606017882 → 1263606017881`), and 10 calls return `Error(Contract, #1225)` instead of `Error(Contract, #1217)`.
- **A harmless internal refactor ([harmless.patch](./harmless.patch), pinned at ledger `66295069`):** replaces manual `if`/`else` clamping on `next_ir_mod` in `pool/src/pool/interest.rs` with `.min(ir_mod_max)` and `.max(ir_mod_min)`.
  - `signet sandbox upgrade-check` **passes with exit `0`** (`report.result: "passed"`): 0 interface findings and 0 breaking or behavioural differences across all 25 calls (every return value, error code, storage write, and event matches A; only sub-0.1% instruction/memory variance appears on the 13 succeeding calls).

### Plain-words report headline

Both bundles were captured against live mainnet traffic where Blend's interest accumulator advances every second, so replaying earlier `submit` calls against a newer fork ledger changes the pool's accrued state compared with when those transactions originally executed. Signet flags all 25 replays as low-fidelity rather than silently calling them unchanged, while still reporting every concrete storage and error difference between A and B.

For both committed bundles, the plain-words summary headline (`upgradereport.Summary.Headline()`, rendered by `signet sandbox report` once `#1196` lands) is:

> Replayed 25 real transactions from the last 1 day against the new build: 0 would get a different result, 0 would emit different events, 0 unchanged. 25 replays are low-fidelity and not counted.

On [breaking.upgrade.json](./breaking.upgrade.json), the report additionally records the failing interface finding:

- `error-renumbered errors.PoolError.InvalidBTokenBurnAmount` — Changing an error value breaks clients matching its numeric code.

### What the bundles contain

Public chain state only — no overrides (`overrides: []`, zero drifted entries). Each committed v2 repro bundle is ~0.30 MB (well under the 5 MB limit) and contains:

- 48 public mainnet ledger entries, 23 absent-key proofs, and 11 protocol-30 network configuration settings;
- the deployed mainnet pool WASM (`a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e`, 57,328 bytes) and the locally built candidate WASM (57,250 bytes);
- the 25 real mainnet `submit` invocations, their recorded A and B outcomes, and the upgrade check report.

| Bundle | Fork ledger | Size | `report.result` | Canonical `bundleHash` |
| --- | --- | --- | --- | --- |
| [breaking.upgrade.json](./breaking.upgrade.json) | `66295086` | 317,845 B (0.30 MB) | `failed` (`upgrade-check` exit `10`) | `29273d471df48e38aeee3b560eb56209d71b86a30d1f976de5dd1dea6a4e56af` |
| [harmless.upgrade.json](./harmless.upgrade.json) | `66295069` | 313,551 B (0.30 MB) | `passed` (`upgrade-check` exit `0`) | `7e14a4add6ac80cd551b68a736548ad93846d000d98f76aa8f00712d93a83bb5` |

### Selected contract provenance

- **Contract:** Blend FixedV2 Lending Pool — `CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD`
- **Published deployment:** `FixedV2` in [blend-capital/blend-utils `mainnet.contracts.json`](https://github.com/blend-capital/blend-utils/blob/main/mainnet.contracts.json)
- **Source repository & commit:** [blend-capital/blend-contracts-v2](https://github.com/blend-capital/blend-contracts-v2) at tag `v2.0.0` (`c19abee5b9be4f49e0cda9057e87d343e5dcc095`)
- **Licence:** MIT (updated on `main` in commit `0bf9b74d22affa230554c0422d29936011c61e75` with zero Rust source changes since `v2.0.0`), permitting patches in this repository.
- **WASM SHA-256 check:**
  - Live mainnet deployed WASM: `a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e` (57,328 bytes), which matches Blend's official SEP-55 Sigstore build attestation (`apps/verifier/src/tiers/testdata/blend-pool-v2.0.0.sigstore.json`, built from `refs/tags/v2.0.0` commit `c19abee5b9be4f49e0cda9057e87d343e5dcc095` with `stellar-cli 22.0.1`).
  - Local rebuild from `v2.0.0` with Rust `1.81.0` (`wasm32-unknown-unknown`) and `stellar-cli 27.1.0` `stellar contract optimize`: `7fcb214e3ba1b764b4f73d7381e949d944f37f2a28ea7b8f589cfdfc2f44c783` (57,250 bytes; 78-byte toolchain/optimizer difference, 0 breaking or behavioural differences against live mainnet).

---

## Command reference

### 1. Replay the committed bundles offline (no RPC, no Rust toolchain)

Both bundles replay deterministically offline with network fetching denied (`signet sandbox replay` verifies that every one of the 25 recorded A and B outcomes reproduces identically, exiting `0` when all 25 match):

```bash
signet sandbox replay examples/upgrade-check-mainnet/breaking.upgrade.json
signet sandbox replay examples/upgrade-check-mainnet/harmless.upgrade.json
```

In `breaking.upgrade.json`, offline replay prints `A error Error(Contract, #1217)  B error Error(Contract, #1225)  ✓` on the 10 affected calls and reproduces the exact `d_rate` storage diff in `--stream` NDJSON output. Passing a different build via `--wasm` exits `10` whenever any call's outcome diverges from what the bundle recorded.

Verify both bundles' canonical v2 hashes independently of the Go CLI:

```bash
node sandbox/protocol/check-bundle-hash.mjs \
  examples/upgrade-check-mainnet/breaking.upgrade.json \
  examples/upgrade-check-mainnet/harmless.upgrade.json
```

### 2. Rebuild both WASMs from source and run the live upgrade check

Requires Rust `1.81.0` with the `wasm32-unknown-unknown` target (Blend `v2.0.0` pins `ethnum 1.5.0`, which requires Rust 1.81), `stellar` CLI, `signet`, and a public Stellar mainnet Soroban RPC URL exported as `MAINNET_RPC_URL` (for example `https://rpc.lightsail.network` or `https://mainnet.sorobanrpc.com`).

```bash
# Clone Blend v2 at the pinned deployment commit
git clone https://github.com/blend-capital/blend-contracts-v2.git
cd blend-contracts-v2
git checkout c19abee5b9be4f49e0cda9057e87d343e5dcc095

# Ensure Rust 1.81.0 + wasm32 target are installed
rustup toolchain install 1.81.0 --target wasm32-unknown-unknown

# Blend's pool crate embeds the compiled pool-factory and backstop WASMs;
# build them first in the order defined by blend-contracts-v2's Makefile.
cargo +1.81.0 build --target wasm32-unknown-unknown --release -p pool-factory
stellar contract optimize --wasm target/wasm32-unknown-unknown/release/pool_factory.wasm
cargo +1.81.0 build --target wasm32-unknown-unknown --release -p backstop
stellar contract optimize --wasm target/wasm32-unknown-unknown/release/backstop.wasm
```

#### Build and check `breaking.patch` (expected `upgrade-check` exit `10`)

```bash
git apply /path/to/signet/examples/upgrade-check-mainnet/breaking.patch
cargo +1.81.0 build --target wasm32-unknown-unknown --release -p pool
stellar contract optimize \
  --wasm target/wasm32-unknown-unknown/release/pool.wasm \
  --wasm-out target/wasm32-unknown-unknown/release/pool.breaking.wasm

signet sandbox upgrade-check CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD \
  --network mainnet \
  --rpc-url "$MAINNET_RPC_URL" \
  --wasm target/wasm32-unknown-unknown/release/pool.breaking.wasm \
  --recent 25 \
  --source-repo https://github.com/blend-capital/blend-contracts-v2 \
  --commit c19abee5b9be4f49e0cda9057e87d343e5dcc095 \
  -o breaking.upgrade.json
```

#### Build and check `harmless.patch` (expected `upgrade-check` exit `0`)

```bash
git checkout -- .
git apply /path/to/signet/examples/upgrade-check-mainnet/harmless.patch
cargo +1.81.0 build --target wasm32-unknown-unknown --release -p pool
stellar contract optimize \
  --wasm target/wasm32-unknown-unknown/release/pool.wasm \
  --wasm-out target/wasm32-unknown-unknown/release/pool.harmless.wasm

signet sandbox upgrade-check CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD \
  --network mainnet \
  --rpc-url "$MAINNET_RPC_URL" \
  --wasm target/wasm32-unknown-unknown/release/pool.harmless.wasm \
  --recent 25 \
  --source-repo https://github.com/blend-capital/blend-contracts-v2 \
  --commit c19abee5b9be4f49e0cda9057e87d343e5dcc095 \
  -o harmless.upgrade.json
```

#### Render the plain-words report (once `#1196` lands)

```bash
signet sandbox report breaking.upgrade.json
signet sandbox report harmless.upgrade.json
```
