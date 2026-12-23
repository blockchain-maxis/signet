# Draft: `p30_features` protocol 30 fixture contract (#1209)

This fixture must live outside the shared `soroban-sdk = "=28.0.0"` workspace (`sandbox/fixtures/Cargo.toml`) so existing fixture WASM bytes stay unchanged.

Building `sandbox/fixtures/wasm/p30_features.wasm` requires `stellar` CLI (`stellar contract build`) and `soroban-sdk = "=30.0.0"`, which are not installed in this local environment.

## Planned files

1. `sandbox/fixtures/crates/p30_features/Cargo.toml` — standalone workspace pinned to `soroban-sdk = "=30.0.0"` with its own `Cargo.lock`.
2. `sandbox/fixtures/crates/p30_features/src/lib.rs`:
   - ML-DSA verification entrypoint (CAP-87) with known-good and known-bad test vectors.
   - `MuxedAddress` round-trip entrypoint.
3. `sandbox/fixtures/build.sh` — build `p30_features` into `sandbox/fixtures/wasm/p30_features.wasm`.
4. `sandbox/fixtures/README.md` — add `p30_features` row referencing the `simulate.rs` tests.
5. `sandbox/simulator/tests/simulate.rs`:
   - On lane `p30`: good ML-DSA signature returns ok, bad signature returns contract error.
   - On lanes `28` and `29`: `contract_install` refuses the WASM with `contract_protocol: 30` and `lane_protocol` in `detail`.
