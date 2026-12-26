# `signet-attestation-registry`

Soroban contract holding signed verifier attestations keyed by WASM hash.
Kept separate from [`identity-registry`](../identity-registry) so the baseline
registry stays untouched.

Status: implemented, not audited. How long entries live is covered in
[Storage lifetime](#storage-lifetime).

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
- **What a record does _not_ prove:** that the verifier is right, that the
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

## Auth matrix

Every write needs exactly one signature, checked with `require_auth`. Nobody
else's works, and the signature covers all the arguments: one given for an
attestation cannot carry another.

| Write                                    | Must be signed by | Refused when signed by                 | Test                                                                             |
| ---------------------------------------- | ----------------- | -------------------------------------- | -------------------------------------------------------------------------------- |
| `initialize`                             | `admin`           | anyone else                            | `auth_initialize_admin_only`                                                     |
| `register_verifier`                      | `verifier`        | the handle's previous owner, the admin | `auth_register_verifier_verifier_only`                                           |
| `attest`                                 | `verifier`        | another registered verifier, the admin | `auth_attest_verifier_only`, `auth_attest_signature_is_bound_to_the_attestation` |
| `revoke`                                 | `verifier`        | another verifier, the admin            | `auth_revoke_verifier_only`                                                      |
| `suspend_verifier`, `unsuspend_verifier` | the current admin | the verifier itself, another verifier  | `auth_suspend_and_unsuspend_admin_only`                                          |
| `set_admin`                              | the current admin | the new admin, a verifier              | `auth_set_admin_current_admin_only`                                              |

The `resolve` call that `register_verifier` and `attest` make on the identity
registry needs no signature of its own. Reads need none either
(`reads_need_no_auth`).

## Interface

Every `pub fn` currently defined in [`src/lib.rs`](./src/lib.rs):

| Method                                                   | Auth        | Returns                  | Errors               |
| -------------------------------------------------------- | ----------- | ------------------------ | -------------------- |
| `initialize(admin: Address, identity_registry: Address)` | `admin`     | `Result<(), Error>`      | `AlreadyInitialized` |
| `admin()`                                                | none (read) | `Result<Address, Error>` | `NotInitialized`     |
| `identity_registry()`                                    | none (read) | `Result<Address, Error>` | `NotInitialized`     |

The full `Error` enum (codes 1–16) is already declared in `src/lib.rs` so
downstream bindings can rely on stable numbering; entry points for verifier
registration, attestation submission/revocation, read/index lookups,
suspension (#1131), and admin rotation will be added to this table as they land
on `main`.

## Errors

A failed call reports `Error(Contract, #N)`, where `N` is one of these codes. The
codes are append-only: a deployed contract keeps its numbering forever.

| Code | Name                          | When                                                                                                                 |
| ---- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 1    | `AlreadyInitialized`          | The attestation registry is already initialized.                                                                     |
| 2    | `NotInitialized`              | The attestation registry has not been initialized yet.                                                               |
| 3    | `VerifierNotRegistered`       | This verifier is not registered on the attestation registry.                                                         |
| 4    | `HandleNotBound`              | This handle is not bound to the verifier's wallet on the identity registry.                                          |
| 5    | `IdentityRegistryUnavailable` | The identity registry could not be called to check the verifier's handle.                                            |
| 6    | `VerdictNotAllowed`           | This verdict does not fit the method: UpgradeCheck takes only Passed or Failed, and no other method takes those two. |
| 7    | `BundleHashRequired`          | An UpgradeCheck attestation must include a bundle hash.                                                              |
| 8    | `InvalidReason`               | The reason code must be 0 for Verified and Passed, and non-zero for every other verdict.                             |
| 9    | `FieldTooLong`                | A field is too long: a handle can have at most 32 bytes, and a source URI or build image at most 256.                |
| 10   | `TooManyVerifiers`            | This wasm hash already has attestations from 16 verifiers, the most it can hold.                                     |
| 11   | `PageTooLarge`                | The page is too large: ask for at most 7 entries at a time.                                                          |
| 12   | `AttestationNotFound`         | This verifier has no attestation to revoke for this wasm hash and method.                                            |
| 13   | `VerifierSuspended`           | This verifier is suspended, so it cannot register or attest until the admin lifts the suspension.                    |
| 14   | `AlreadySuspended`            | This verifier is already suspended.                                                                                  |
| 15   | `NotSuspended`                | This verifier is not suspended.                                                                                      |
| 16   | `TooManySuspended`            | No more verifiers can be suspended, because 64 already are.                                                          |

TypeScript callers get the same messages from
[`packages/types/src/attestation-errors.ts`](../../types/src/attestation-errors.ts).
[`scripts/check-contract-errors.mjs`](../../../scripts/check-contract-errors.mjs)
fails in CI when the enum, that file and this table differ, or when an existing
code changes.

## Resource limits

One wasm hash can hold 64 records: 16 verifiers with one record for each of the
four methods. The worst case of each resource, with every field at its maximum
length, against the network's limit for one transaction:

| Limit                           | Per transaction | Worst case | Call                                             | Headroom      |
| ------------------------------- | --------------- | ---------- | ------------------------------------------------ | ------------- |
| Return value and events (bytes) | 16,384          | **67,788** | `get`, 64 records                                | **4.1× over** |
|                                 |                 | 7,432      | `list`, 7 records                                | 2.2×          |
|                                 |                 | 1,044      | `attest`, overwrite                              | 15×           |
| Ledger entries in the footprint | 400             | 67         | `get`, 64 records                                | 6×            |
| Memory (bytes)                  | 41,943,040      | 2,537,188  | `attest`, overwrite                              | 16×           |
| Write bytes                     | 132,096         | 7,160      | `attest`, 64th entry                             | 18×           |
| Instructions                    | 400,000,000     | 15,770,369 | `get`, 64 records, 63 suspended verifiers        | 25×           |
| Write entries                   | 200             | 5          | `register_verifier`                              | 40×           |
| Disk read entries               | 200             | 0          | none reads from disk unless an entry is archived | —             |
| Disk read bytes                 | 200,000         | 0          | same                                             | —             |

**A submitted `get` fails once a hash has more than about 15 of the largest
records.** The network counts a call's return value together with its events
([`InvokeHostFunctionOpFrame.cpp`](https://github.com/stellar/stellar-core/blob/master/src/transactions/InvokeHostFunctionOpFrame.cpp)),
and each of those records is about 1,060 bytes. So:

- **Reading by simulation**, as the website does, is not held to this limit,
  only to instructions and memory. `get` works there at the full cap.
- **In a transaction**, for example to extend records, call `list` instead. Its
  page is capped at 7 records for this reason.
- **From another contract**, `get` is not limited by it either. Only what the
  outermost call returns is counted.

The worst cases are measured by [`src/cost_test.rs`](./src/cost_test.rs) on the
release wasm, on 2026-12-26. To measure again, from `packages/contracts`:

```bash
stellar contract build
cargo test -p signet-attestation-registry wasm_costs -- --ignored --nocapture
```

`cargo test` compares the same calls with `cost_baseline.json`. It runs the
contract natively, so its instruction and memory figures are lower than these.

The limits were read from testnet and mainnet on the same day, and are the same
on both (stellar-cli 25.2.0):

```bash
stellar network settings --network testnet --output json-formatted
stellar network settings --rpc-url <mainnet RPC> \
  --network-passphrase 'Public Global Stellar Network ; September 2015' --output json-formatted
```

## Storage lifetime

Every entry has a time to live (TTL), counted in ledgers, and archives when it
runs out. The day figures below assume ~5s ledgers.

| Constant        | Entries                                                                                  | Value                         |
| --------------- | ---------------------------------------------------------------------------------------- | ----------------------------- |
| `RECORD_TTL`    | `Record(wasm_hash, verifier, method)`                                                    | 2,073,600 ledgers (~120 days) |
| `INDEX_TTL`     | `Index(wasm_hash)`                                                                       | same as `RECORD_TTL`          |
| `VERIFIER_TTL`  | `Verifier(address)`, `VerifierAt(position)`, `VerifierSlot(address)`                     | same as `RECORD_TTL`          |
| `INSTANCE_TTL`  | The instance (admin, identity registry, verifier count, suspended set) and the wasm code | same as `RECORD_TTL`          |
| `TTL_THRESHOLD` | Reads and the instance: extend only below this                                           | 1,589,760 ledgers (~92 days)  |

Why these values:

- **~120 days** outlives a quiet quarter with a month to spare. It is also
  mainnet's minimum persistent TTL (2,073,600), so the 30 days that
  `identity-registry` uses would never extend anything there.
- **~92 days** is the longest quarter, so any entry a call extends or leaves
  alone still has at least a quarter left. A busy entry is extended at most
  about once every 28 days.
- **One value for all four**, because a record is only readable through the
  instance and the index. The instance can still run out up to 28 days before
  a fresh record, because `attest` leaves it alone above the threshold.
- **The ceiling** is the network's `max_entry_ttl`: 3,110,400 ledgers
  (~180 days) on testnet and mainnet, read from both on 2026-12-23. Check it
  again before raising a constant.

### What extends what

| Call                    | Extends                                                                                         |
| ----------------------- | ----------------------------------------------------------------------------------------------- |
| Every entry point       | The instance, once it is below `TTL_THRESHOLD`                                                  |
| `attest`                | Its record, the index and the verifier's `Verifier` entry, all to the same ledger               |
| `register_verifier`     | The verifier's `Verifier`, `VerifierAt` and `VerifierSlot` entries, also when registering again |
| `get`, `get_by`, `list` | The index and every record returned, each once it is below `TTL_THRESHOLD`                      |
| `revoke`                | The index, if entries are left in it and it is below `TTL_THRESHOLD`                            |

`get_verifier` and `list_verifiers` extend only the instance. A suspended
verifier's records are not returned by `get` and `list`, so those calls do not
extend them.

### When a record archives before its index

`get` reads the index and then one record per entry, so a live index can lead to
an archived record. Since protocol 23
([CAP-66](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0066.md))
that is neither an error nor a missing record:

- **Simulation** succeeds and returns the record's real value. It lists the
  record in
  [`archivedSorobanEntries`](https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/simulateTransaction),
  inside the returned `transactionData`, and puts its key in the `readWrite`
  footprint. There is normally **no `restorePreamble`**. The docs keep that for
  the rare case where a separate restore transaction is needed first.
- **Submitting** that transaction
  [restores the record before the contract runs](https://developers.stellar.org/docs/learn/fundamentals/contract-development/storage/state-archival),
  and the caller pays the rent. A restored entry starts at the network's minimum
  persistent TTL. On testnet that is 120,960 ledgers (~7 days), so `get` then
  extends it to `RECORD_TTL`; on mainnet it is already ~120 days, so `get`
  leaves it there. A transaction whose footprint
  has an archived entry that is not listed fails with
  `INVOKE_HOST_FUNCTION_ENTRY_ARCHIVED`.

Checked on testnet (protocol 30) on 2026-12-23: simulating `resolve` on
`identity-registry` for a handle whose entry had archived returned the wallet,
with `archivedSorobanEntries: [0]` and no `restorePreamble`.

What an API that reads by simulation must do:

- Use the returned records. They are complete and current, archived or not.
- To notice archival, look at `archivedSorobanEntries`. A check for
  `restorePreamble` alone (`rpc.Api.isSimulationRestore` in the JS SDK) misses
  the normal case. Treat a non-empty list as "due for a keep-alive", not as a
  failed read.
- If a `restorePreamble` does come back, the values are still those the call
  would return after the restore.
- Never turn a failed simulation into an empty list. Empty means "no
  attestations", and only a successful simulation can say that.

The test host emulates the same restore. `untouched_record_archives_after_ttl`
in [`src/test.rs`](./src/test.rs) pins it.

### Keep-alive

**A simulated read extends nothing**, because its footprint is discarded. If the
only traffic is a website reading by simulation, every entry runs down as if
nobody were using the registry. An operator has to extend the instance, and the
records worth keeping, on a schedule shorter than the TTLs above. See
[`docs/DEPLOYMENT.md` §11](../../../docs/DEPLOYMENT.md#11-keeping-the-instance-alive-and-restoring-it-after-archival)
for the commands. Its `--ledgers-to-extend 518400` is `identity-registry`'s
window; use `2073600` here. Extending the instance does not extend the records,
which each need their own storage key.

## Becoming a verifier

The planned flow for an external verifier is:

1. Claim a handle on the configured `identity-registry` contract.
2. Register the verifier key with `register_verifier` (binds the key to the
   resolved handle).
3. Sign and submit attestations with `attest`.

_(Only `initialize`, `admin`, and `identity_registry` are currently on `main`;
steps 2 and 3 land in follow-up PRs.)_

## Methods and verdicts

Each `Attestation` records one `Method` and one `Verdict`. By design a verifier
holds **at most one current record per `(wasm_hash, verifier, method)`** —
re-attesting the same pair supersedes the previous record.

| `Method`           | `source_uri`                                                         | `source_sha256`                 | Notes                                               |
| ------------------ | -------------------------------------------------------------------- | ------------------------------- | --------------------------------------------------- |
| `Sep58Rebuild`     | Copy of the WASM's SEP-58 `source_uri` (`""` when content-addressed) | Copy of SEP-58 `source_sha256`  | `build_image` carries SEP-58 `bldimg`               |
| `Sep55Attestation` | `github:<owner>/<repo>@<commit>` (omit `@<commit>` only when absent) | `None`                          | Derived from SEP-55 metadata and GitHub attestation |
| `OutOfBand`        | Downloaded archive URI (or codeload URL)                             | SHA-256 of the downloaded bytes | For contracts built outside SEP-58/SEP-55           |
| `UpgradeCheck`     | Method-specific                                                      | Method-specific                 | Paired with `Passed` / `Failed` outcomes            |

`Verdict` variants in `src/lib.rs`: `Verified`, `Mismatch`, `Unreproducible`,
`Error`, `Passed`, `Failed`.

Reason codes referenced by `Attestation.reason` are documented in
[`REASONS.md`](./REASONS.md) and defined in [`reasons.json`](./reasons.json)
(mirrored in [`packages/types/src/attestation-reasons.ts`](../../types/src/attestation-reasons.ts)).

## Declared Events

The contract declares typed events using `#[contractevent]`:

| Event                 | Topics                                                          | Data                                             | Description                                                                       |
| --------------------- | --------------------------------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------- |
| `Initialized`         | `[ symbol("initialized") ]`                                     | `[ address(admin), address(identity_registry) ]` | Registry initialized.                                                             |
| `VerifierRegistered`  | `[ symbol("verifier_registered"), address(verifier) ]`          | `string(handle)`                                 | Verifier registered, or registered again under another handle.                    |
| `Attested`            | `[ symbol("attested"), bytes32(wasm_hash), address(verifier) ]` | `Attestation` map                                | Verdict signed. Replaces the verifier's earlier one for the same hash and method. |
| `AttestationRevoked`  | `[ symbol("revoked"), bytes32(wasm_hash), address(verifier) ]`  | `Method`                                         | Verdict withdrawn by its verifier.                                                |
| `VerifierSuspended`   | `[ symbol("verifier_suspended"), address(verifier) ]`           | void                                             | Verifier suspended by the admin.                                                  |
| `VerifierUnsuspended` | `[ symbol("verifier_unsuspended"), address(verifier) ]`         | void                                             | Suspension lifted.                                                                |
| `AdminChanged`        | `[ symbol("admin_changed") ]`                                   | `[ address(old_admin), address(new_admin) ]`     | Admin rotated.                                                                    |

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
