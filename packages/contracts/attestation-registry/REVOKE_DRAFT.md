# Draft: `revoke` entry point (#1130)

Blocked on `#1125` (the `attestation-registry` crate and `attest` implementation do not exist on `main` yet).

## Planned signature and invariants

```rust
/// Withdraws the caller's own current verdict for `(wasm_hash, verifier, method)`.
///
/// `get` returns current verdicts only; the event stream preserves history.
pub fn revoke(
    env: Env,
    verifier: Address,
    wasm_hash: BytesN<32>,
    method: Method,
) -> Result<(), Error>
```

1. Call `require_initialized(&env)?`, then `verifier.require_auth()`.
2. Must succeed even when the verifier's handle is no longer bound or the verifier is suspended (admin cannot revoke on a verifier's behalf).
3. If `Record(wasm_hash, verifier, method)` is absent, return `Err(Error::AttestationNotFound)`.
4. Remove `Record(wasm_hash, verifier, method)` and its `(verifier, method)` entry from `Index(wasm_hash)` while preserving the order of all other entries. Leave other methods for the same verifier intact.
5. Bump `Index(wasm_hash)` TTL if non-empty (or remove it when empty), and bump instance TTL.
6. Publish `AttestationRevoked { #[topic] wasm_hash, #[topic] verifier, method }` with topics `[Symbol("revoked"), BytesN<32>, Address]` and `data_format = "single-value"` (`Method`).
7. A subsequent `attest` by the same verifier for the same `(wasm_hash, method)` appends to the end of `Index(wasm_hash)`.

## Required tests (once `#1125` merges)

- `revoke_removes_record_and_index_entry`
- `revoke_one_method_keeps_the_verifiers_other_methods`
- `revoke_keeps_other_verifiers_order`
- `revoke_unknown_fails`
- `revoke_then_attest_appends_at_end`
- `revoke_requires_verifier_auth`
- `revoke_after_handle_released_works`
- `revoke_emits_event`
