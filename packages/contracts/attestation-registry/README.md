# `signet-attestation-registry`

Soroban contract holding signed verifier attestations keyed by WASM hash.
Kept separate from `identity-registry` so the baseline registry stays untouched.

Status: scaffolded (`initialize`, getters, and shared types).

## Build and test

```bash
# Native unit tests (from packages/contracts)
cargo test --locked -p signet-attestation-registry

# Wasm build (requires stellar-cli)
stellar contract build --package signet-attestation-registry
```
