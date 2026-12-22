# attestation-registry

Soroban contract that holds signed verifier verdicts, keyed by contract wasm
hash (Signet Verify).

> **Status:** in development, not deployed.

## Build & test

```bash
# From repo root
cargo test --manifest-path packages/contracts/attestation-registry/Cargo.toml

# Needs stellar-cli 25.2.0 or newer
cd packages/contracts && stellar contract build
```
