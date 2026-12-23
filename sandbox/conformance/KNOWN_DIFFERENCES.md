# Known differences between the host and the shared spec reader

The conformance suite (#547) holds the simulator's `spec_extract`,
`spec_encode_args` and `spec_diff` to the shared TS reader in `packages/spec`: the same
SpecJson, and the same `ScVal` bytes and verdict for every argument value in
`corpus.json`. A difference listed here is skipped by
`sandbox/simulator/tests/conformance.rs`, and must be justified line by line.
Anything not listed fails CI.

- `sdkVersion` (SpecJson): each side names the decoder that read the spec, not
  the contract. The TS reader records the `@stellar/stellar-sdk` version it
  decoded with (`16.1.0`); the host records its XDR crate
  (`signet-simulator/stellar-xdr@28.0.0`). Both are provenance of the reading,
  and they differ by design.

- `cap86-sparse-option` (`spec_diff`, #570): a struct field added is
  breaking in the reader's `diffSpecs`, which sees the interface only. The
  host also reads the new build's imports: when it decodes structs through
  CAP-86's sparse unpack (`sparse_map_unpack_to_linear_memory`, which
  soroban-sdk 28 builds import) and the new field is an `Option`, a value
  stored without the field still decodes, with the field `None`. The host
  calls that change compatible, under this rule, and says so on the change.
  Every other change agrees on breaking vs compatible.

No argument encoding in the corpus differs: every value there encodes to the
same bytes, and every refusal is a refusal on both sides.

One difference is outside the corpus. On a protocol 30 ledger the host accepts
a `W…` muxed contract address (CAP-84) for a `MuxedAddress` parameter. The
reader cannot: `@stellar/stellar-sdk` 16.4.1 has the XDR type but no `W…`
strkey, so it refuses the value for every spec type. No fixture has a
`MuxedAddress` parameter, so no corpus case is skipped for this. Remove this
note when the reader accepts `W…`. (Both refuse `W…` for `Address`, which the
corpus does pin.)
