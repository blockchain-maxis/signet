# Attestation Reason Codes

`Attestation.reason` is an unsigned 32-bit integer (`u32`) stored on-chain by the attestation registry.
The canonical machine-readable source of truth is [`reasons.json`](./reasons.json), mirrored in
`packages/types/src/attestation-reasons.ts` and guarded by `scripts/check-attestation-reasons.mjs`.

## Rules

- `0` means no reason (required for `Verified` and `Passed` verdicts).
- **Append-only:** add new codes at the next free number in the matching range.
- **Never renumber or reuse** an existing code.
- **Never rename** a frozen code's `slug` (the public API emits it in `unverifiedReasons[]`).
- **Retired codes** stay listed in `reasons.json`, TypeScript, and this table marked as retired.

## Ranges

- `1xx` — any method (infrastructure, source retrieval, timeouts, internal errors)
- `2xx` — `Sep58Rebuild` (SEP-58 v0.6.0 contractmetav0 build metadata and container rebuild)
- `3xx` — `Sep55Attestation` (SEP-55 build provenance attestation)
- `4xx` — `OutOfBand` (submitted source archive verification)
- `5xx` — `UpgradeCheck` (historical call replay and interface compatibility checks)

## Table

| Code | Slug | Methods | Verdicts | Text |
| --- | --- | --- | --- | --- |
| 101 | `source_unavailable` | Sep58Rebuild, Sep55Attestation, OutOfBand, UpgradeCheck | Unreproducible, Error | The contract source code could not be downloaded or read. |
| 102 | `build_timed_out` | Sep58Rebuild, Sep55Attestation, OutOfBand, UpgradeCheck | Unreproducible, Error | The verification run exceeded the verifier's time limit. |
| 103 | `internal_error` | Sep58Rebuild, Sep55Attestation, OutOfBand, UpgradeCheck | Error | The verifier hit an internal error while checking this contract. |
| 104 | `wasm_not_found` | Sep58Rebuild, Sep55Attestation, OutOfBand, UpgradeCheck | Unreproducible, Error | The contract bytecode could not be found on the source network. |
| 105 | `archive_unsafe_or_unsupported` | Sep58Rebuild, Sep55Attestation, OutOfBand, UpgradeCheck | Unreproducible | The source archive format is unsupported or failed safety checks. |
| 201 | `sep58_metadata_missing` | Sep58Rebuild | Unreproducible | The contract bytecode has no SEP-58 build metadata in contractmetav0. |
| 202 | `sep58_metadata_incomplete` | Sep58Rebuild | Unreproducible | The SEP-58 build metadata is missing required fields. |
| 203 | `build_image_not_allowed` | Sep58Rebuild | Unreproducible | The SEP-58 build image is not on the verifier's pinned image allowlist. |
| 204 | `build_arguments_not_allowed` | Sep58Rebuild | Unreproducible | The SEP-58 build arguments or options are not permitted by the verifier. |
| 205 | `rebuild_hash_mismatch` | Sep58Rebuild | Mismatch | Rebuilding the claimed source with the SEP-58 metadata produced a different WASM hash. |
| 206 | `build_failed` | Sep58Rebuild | Unreproducible, Error | The SEP-58 container build failed before producing a WASM binary. |
| 207 | `sep58_source_hash_mismatch` | Sep58Rebuild | Mismatch, Unreproducible | The downloaded SEP-58 source archive did not match the declared source_sha256. |
| 301 | `sep55_attestation_not_found` | Sep55Attestation | Unreproducible | No SEP-55 build provenance attestation was found for this WASM hash. |
| 302 | `sep55_repo_mismatch` | Sep55Attestation | Mismatch | The SEP-55 attestation was signed for a different repository than the claimed source. |
| 303 | `sep55_attestation_invalid` | Sep55Attestation | Mismatch, Unreproducible | The SEP-55 build provenance attestation failed verification. |
| 401 | `oob_source_hash_mismatch` | OutOfBand | Mismatch, Unreproducible | The submitted source archive did not hash to the declared source SHA-256. |
| 402 | `oob_rebuild_hash_mismatch` | OutOfBand | Mismatch | Rebuilding the submitted source archive produced a different WASM hash. |
| 501 | `upgrade_call_failed` | UpgradeCheck | Failed | At least one replayed historical call failed against the new contract build. |
| 502 | `upgrade_interface_changed` | UpgradeCheck | Failed | The new contract build removed or incompatibly changed an existing function interface. |
