# attestation-registry

Soroban contract that holds signed verifier verdicts, keyed by contract wasm
hash (Signet Verify).

> **Status:** in development, not deployed.

## Admin powers

The admin can suspend a verifier, unsuspend a verifier, and rotate the admin
key. Nothing else: it cannot create, edit or delete an attestation, so a
compromised admin can censor but never impersonate.

| Method | Auth | Errors | Event |
|--------|------|--------|-------|
| `suspend_verifier(verifier)` | `admin` | `VerifierNotRegistered`, `AlreadySuspended`, `TooManySuspended` | `[ symbol("verifier_suspended"), address(verifier) ]`, data void |
| `unsuspend_verifier(verifier)` | `admin` | `NotSuspended` | `[ symbol("verifier_unsuspended"), address(verifier) ]`, data void |
| `set_admin(new_admin)` | current `admin` | — | `[ symbol("admin_changed") ]`, data `[ address(old_admin), address(new_admin) ]` |

All three return `NotInitialized` before `initialize`.

A suspended verifier cannot `attest` or register again, and `get` and `list`
leave its records out. It can still `revoke`. Its records stay in storage, so
unsuspending brings them back, with one exception: when a new verifier meets a
full index (16 verifiers for one hash), suspended verifiers' entries are dropped
from that index to make room. An evicted record does not come back when its
verifier is unsuspended; the verifier has to attest again.

## Build & test

```bash
# From repo root
cargo test --manifest-path packages/contracts/attestation-registry/Cargo.toml

# Needs stellar-cli 25.2.0 or newer
cd packages/contracts && stellar contract build
```
