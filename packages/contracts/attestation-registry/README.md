# `signet-attestation-registry`

Soroban contract holding signed verifier attestations keyed by WASM hash.
Kept separate from [`identity-registry`](../identity-registry) so the baseline
registry stays untouched.

Status: scaffolded (`initialize`, getters, and shared types). Verifier
registration, attestation writes, index reads, verifier suspension (#1131), and
the full TTL/archival policy (#1132) are not yet on `main`.

> **Unrelated to the indexer's "attestation worker".**
> [`apps/indexer/src/workers/attestation.ts`](../../../apps/indexer/src/workers/attestation.ts)
> indexes `claimed` / `released` / `revoked` handle-binding events from
> `identity-registry`. This contract stores **contract verification
> attestations** keyed by WASM hash.

## Build and test

```bash
# Native unit tests (from packages/contracts)
cargo test --locked -p signet-attestation-registry

# Wasm build (requires stellar-cli)
stellar contract build --package signet-attestation-registry
```

## Deploy (testnet)

Deploy and initialize with [`infra/deploy-attestation-registry.sh`](../../../infra/deploy-attestation-registry.sh).
Pass all inputs via environment variables (`IDENTITY_REGISTRY_ID` plus either
`STELLAR_ACCOUNT` or `ATTESTATION_DEPLOYER_SECRET`); the script refuses
`NETWORK=mainnet` until the audit and multisig gates in
[`docs/DEPLOYMENT.md` §10](../../../docs/DEPLOYMENT.md#10-going-to-mainnet) are
cleared. On success it prints `ATTESTATION_REGISTRY_ID=<id>` and verifies both
the on-chain WASM sha256 and the `identity_registry` read-back.

## Trust model

- **What a record proves:** the named `verifier` address signed this `verdict`
  for this `wasm_hash` and `method` at this `ledger`, and that key held the
  recorded Signet `handle` when it signed.
- **What a record does *not* prove:** that the verifier is right, that the
  contract code is safe or free of bugs, or anything like an endorsement or
  approval by Signet.
- **Admin powers:** by design the admin can only suspend/unsuspend a verifier
  and rotate the admin key (tracked in #1131). The admin can never forge,
  overwrite, or delete an attestation on a verifier's behalf.
- **Immutability:** like `identity-registry`, this contract has no upgrade
  entry point. Fixing a defect means deploying a new contract id and having
  verifiers re-attest on the new deployment.

See [`docs/SECURITY_REVIEW.md` §8](../../../docs/SECURITY_REVIEW.md#8-attestation-registry-contract)
for the checklist PRs touching `src/lib.rs` must keep true.

## Interface

Every `pub fn` currently defined in [`src/lib.rs`](./src/lib.rs):

| Method | Auth | Returns | Errors |
| --- | --- | --- | --- |
| `initialize(admin: Address, identity_registry: Address)` | `admin` | `Result<(), Error>` | `AlreadyInitialized` |
| `admin()` | none (read) | `Result<Address, Error>` | `NotInitialized` |
| `identity_registry()` | none (read) | `Result<Address, Error>` | `NotInitialized` |

The full `Error` enum (codes 1–16) is already declared in `src/lib.rs` so
downstream bindings can rely on stable numbering; entry points for verifier
registration, attestation submission/revocation, read/index lookups,
suspension (#1131), and admin rotation will be added to this table as they land
on `main`.

## Becoming a verifier

The planned flow for an external verifier is:

1. Claim a handle on the configured `identity-registry` contract.
2. Register the verifier key with `register_verifier` (binds the key to the
   resolved handle).
3. Sign and submit attestations with `attest`.

*(Only `initialize`, `admin`, and `identity_registry` are currently on `main`;
steps 2 and 3 land in follow-up PRs.)*

## Methods and verdicts

Each `Attestation` records one `Method` and one `Verdict`. By design a verifier
holds **at most one current record per `(wasm_hash, verifier, method)`** —
re-attesting the same pair supersedes the previous record.

| `Method` | `source_uri` | `source_sha256` | Notes |
| --- | --- | --- | --- |
| `Sep58Rebuild` | Copy of the WASM's SEP-58 `source_uri` (`""` when content-addressed) | Copy of SEP-58 `source_sha256` | `build_image` carries SEP-58 `bldimg` |
| `Sep55Attestation` | `github:<owner>/<repo>@<commit>` (omit `@<commit>` only when absent) | `None` | Derived from SEP-55 metadata and GitHub attestation |
| `OutOfBand` | Downloaded archive URI (or codeload URL) | SHA-256 of the downloaded bytes | For contracts built outside SEP-58/SEP-55 |
| `UpgradeCheck` | Method-specific | Method-specific | Paired with `Passed` / `Failed` outcomes |

`Verdict` variants in `src/lib.rs`: `Verified`, `Mismatch`, `Unreproducible`,
`Error`, `Passed`, `Failed`.

Reason codes referenced by `Attestation.reason` are documented in
[`REASONS.md`](./REASONS.md) and defined in [`reasons.json`](./reasons.json)
(mirrored in [`packages/types/src/attestation-reasons.ts`](../../types/src/attestation-reasons.ts)).

## Declared Events

The contract declares typed events using `#[contractevent]`:

| Event | Topics | Data | Description |
|-------|--------|------|-------------|
| `Initialized` | `[ symbol("initialized") ]` | `[ address(admin), address(identity_registry) ]` | Registry initialized. |
| `VerifierRegistered` | `[ symbol("verifier_registered"), address(verifier) ]` | `string(handle)` | Verifier registered, or registered again under another handle. |
| `Attested` | `[ symbol("attested"), bytes32(wasm_hash), address(verifier) ]` | `Attestation` map | Verdict signed. Replaces the verifier's earlier one for the same hash and method. |
| `AttestationRevoked` | `[ symbol("revoked"), bytes32(wasm_hash), address(verifier) ]` | `Method` | Verdict withdrawn by its verifier. |
| `VerifierSuspended` | `[ symbol("verifier_suspended"), address(verifier) ]` | void | Verifier suspended by the admin. |
| `VerifierUnsuspended` | `[ symbol("verifier_unsuspended"), address(verifier) ]` | void | Suspension lifted. |
| `AdminChanged` | `[ symbol("admin_changed") ]` | `[ address(old_admin), address(new_admin) ]` | Admin rotated. |

Every write publishes exactly one event and every read publishes none.

The `Attestation` map has all eight fields as symbol keys. A `source_sha256` or
`bundle_hash` that is not set is there with a void value. A `Method` or
`Verdict` is a one-symbol vector, such as `[ symbol("Sep58Rebuild") ]`.

Tests in [`src/test.rs`](./src/test.rs) pin each layout, and
`contract_spec_declares_every_event` pins what the wasm's spec says about it.
Changing one breaks every reader of a deployed registry, so add a new event
instead.

### Rebuilding history

The contract stores only the latest verdict per `(wasm_hash, verifier, method)`.
Earlier ones exist only as events. To rebuild them:

1. Read this contract's `attested` and `revoked` events in ledger order. Filter
   by contract id: `identity-registry` also has a `revoked` event, with a
   different layout.
2. Key each one by the `wasm_hash` and `verifier` topics plus the method, which
   is in the data: the `method` field of `attested`, all of `revoked`.
3. An `attested` replaces the current verdict for its key, and a `revoked` clears
   it. What was replaced or cleared is the history.

The result can hold more than `get` returns, for two reasons:

- `get` leaves out suspended verifiers. Follow `verifier_suspended` and
  `verifier_unsuspended` to do the same.
- A full index drops suspended verifiers' entries when a new verifier attests,
  and **no event is published for that**. Use `get` for what is current.

`attested` does not carry the handle. It is the one in the verifier's latest
`verifier_registered` before it. An RPC node keeps events only for a limited
time, so a full history needs an indexer that has followed the contract since
it was deployed.
