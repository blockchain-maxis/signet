# @signet/contracts — Soroban smart contracts

Rust/Soroban smart contracts for Signet, managed as a Cargo workspace
(separate from the pnpm/TypeScript workspace).

## Crates

- [`identity-registry`](./identity-registry) — binds a Stellar wallet to a
  Signet identity via signed, on-chain claims. Implemented; unit tests over
  known cases plus property tests (see [Testing](#testing)). Before changing
  its `src/lib.rs`, read the properties a PR must keep true in
  [`docs/SECURITY_REVIEW.md` §7](../../docs/SECURITY_REVIEW.md#7-identity-registry-contract):
  auth matrix, admin powers, handle rules, storage/TTL, counter, events and
  error codes.
- [`attestation-registry`](./attestation-registry) — stores signed verifier
  attestations keyed by deployed WASM hash (`signet-attestation-registry`),
  separate from `identity-registry`. Currently scaffolded (`initialize`,
  `admin`, `identity_registry`, and shared types); unit tests and committed
  snapshots live under `attestation-registry/src/test.rs` and
  `attestation-registry/test_snapshots/`. Before changing its `src/lib.rs`,
  read [`docs/SECURITY_REVIEW.md` §8](../../docs/SECURITY_REVIEW.md#8-attestation-registry-contract).
- [`attestation-registry`](./attestation-registry) — holds signed verifier
  attestations keyed by deployed WASM hash, kept separate from the baseline
  identity registry. Scaffolded (`initialize`, getters, and shared types).

## Prerequisites

- Rust (stable) — https://rustup.rs
- `wasm32v1-none` target:

  ```bash
  rustup target add wasm32v1-none
  ```

- Stellar CLI v25.2.0 or newer (required: soroban-sdk 29 only builds through `stellar contract build`):

  ```bash
  cargo install --locked stellar-cli
  ```

## Build

```bash
# Native build + tests
cargo test --manifest-path packages/contracts/Cargo.toml

# Wasm build (deployment artifact)
cd packages/contracts && stellar contract build
```

## Testing

Three layers, in the `contracts` CI job's `cargo test` run:

- **Unit tests** (`identity-registry/src/test.rs`) — known cases: each
  entrypoint's happy path, each error, and the auth requirements. Each one also
  writes a committed snapshot under `identity-registry/test_snapshots/`, so a
  change in observable behaviour (an SDK or protocol upgrade included) shows up
  as a reviewable diff.
- **Property tests** (`identity-registry/src/property_test.rs`) — the _rules_
  those cases are examples of, checked by `proptest` against generated input:
  handle validation against an independent oracle over arbitrary byte strings,
  `resolve_batch` either side of `MAX_BATCH_SIZE`, and the invariant that
  `count` equals the number of live bindings after any sequence of
  claim / release / transfer / revoke. Nothing archives in the test host, so
  there the counter is exact. On a real network it is only an upper bound (see
  `count` in `src/lib.rs`). These run with snapshot capture off —
  a file per generated case would be hundreds of them, differing every run.
  The attestation registry has its own
  (`attestation-registry/src/property_test.rs`): `attest` against an oracle of
  its rules, and `get` and `list` against a model after every call in a random
  sequence of register / attest / revoke / suspend / unsuspend, the verifier cap
  and eviction included.
- **Resource-cost tests** (`identity-registry/src/cost_test.rs`) — resource regression
  tests measuring instructions, memory, read/write entries, read/write bytes, and event
  bytes for each entry point against a committed baseline (`identity-registry/cost_baseline.json`).
  The test allows a small tolerance (5% for CPU instructions and memory; 0% for entries).
  The attestation registry has its own (`attestation-registry/src/cost_test.rs` and
  `attestation-registry/cost_baseline.json`), with the largest records and fullest
  index it allows, and the size of each return value as one more metric.
  To rewrite both baselines on purpose, run:

  ```bash
  UPDATE_GOLDEN=1 cargo test --manifest-path packages/contracts/Cargo.toml
  ```

  Add `-p identity-registry` or `-p signet-attestation-registry` for one of them.
  Commit the new baseline with the change that moved it, and say in the PR why it
  moved. If the attestation registry's costs went up, update its
  [Resource limits](./attestation-registry/README.md#resource-limits) table too.

`proptest` is a dev-dependency, so none of this reaches the deployment wasm.

When a property fails, proptest shrinks the input to a minimal counter-example
and records its seed in the crate's `proptest-regressions/`. Commit that file:
it turns the failure into a permanent regression case.

## Spec and TypeScript bindings

[`attestation-registry/spec.json`](./attestation-registry/spec.json) and
[`packages/attestation-registry-client`](../attestation-registry-client) are
generated from the attestation registry's wasm. **A PR that changes that
contract's interface, or the doc comments on it, regenerates them:**

```bash
(cd packages/contracts && stellar contract build)
node scripts/generate-attestation-bindings.mjs
```

This needs stellar-cli 25.2.0. The `contracts` CI job runs the script with
`--check` and fails when the committed files do not match the contract.

## Size budget

The release wasm is the on-chain deployment artifact, so its size is a cost and
a footprint concern. CI enforces a budget in the `contracts` job (see
[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)): the build fails if
`identity_registry.wasm` exceeds **20 KB** (`BUDGET_BYTES=20480`).

That step logs `identity_registry.wasm: <size> bytes (budget 20480 bytes)` on
every run, so read the current size there rather than from a number copied into
this file. The budget leaves headroom for planned growth while catching accidental bloat — a heavy dependency, or a release
profile that lost `opt-level = "z"` / `lto` / `strip`. Raise `BUDGET_BYTES`
deliberately when a size increase is expected and justified.
