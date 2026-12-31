# @signet/verifier

Checks where a deployed contract's code came from and signs the result on the
attestation registry. It checks GitHub build attestations (SEP-55). The SEP-58
rebuild in `src/tiers/sep58.ts` is not connected yet, so a contract with SEP-58
metadata is reported as not checked by that method. To run your own, see
[`docs/VERIFIER.md`](../../docs/VERIFIER.md).

```bash
pnpm --filter @signet/verifier start verify <C… or wasm hash>   # check one and sign it
pnpm --filter @signet/verifier start seed <file.json>           # check a list
pnpm --filter @signet/verifier start register                   # register this verifier
pnpm --filter @signet/verifier start        # work through queued jobs (needs DATABASE_URL)
pnpm --filter @signet/verifier test         # unit tests
pnpm --filter @signet/verifier typecheck
```

## Integration tests

`test:integration` also rebuilds a fixture contract in the real, pinned
`stellar/stellar-cli` image and asks GitHub for a real SEP-55 attestation
(#1157). Both are skipped unless `VERIFIER_INTEGRATION=1`, and the second also
needs a GitHub token in `VERIFIER_GITHUB_TOKEN`. The rebuild needs Docker with
buildx and network access.

```bash
VERIFIER_INTEGRATION=1 pnpm --filter @signet/verifier test:integration
```

The fixture is in `test/fixture-contract`. After changing its source or
`test/fixture-contract/PINNED_IMAGE`, rebuild it and commit the result; CI runs the same script with
`--check`:

```bash
bash apps/verifier/test/fixture-contract/build.sh
```

## Two networks

The verifier reads a contract's wasm from the network the contract lives on
(the **source** network, mainnet for the demo) and submits `attest` to the
attestation registry on the **registry** network (testnet). The wasm hash is
the same on both. Each network is checked against its RPC URL at startup, so a
network set to mainnet with its RPC left at a testnet host fails immediately
instead of reading or writing the wrong chain. Mainnet has no public SDF RPC
host, so a mainnet source needs `VERIFIER_SOURCE_RPC_URL`.

## Configuration

Read once at startup by `loadConfig` in [`src/config.ts`](src/config.ts). An
empty value counts as unset.

| Variable                      | Default                               | Meaning                                                                                           |
| ----------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `VERIFIER_SOURCE_NETWORK`     | `testnet`                             | Network the contracts and their wasm are read from.                                               |
| `VERIFIER_SOURCE_RPC_URL`     | the testnet RPC                       | Soroban RPC for the source network. **Required** when the source network is mainnet.              |
| `VERIFIER_REGISTRY_NETWORK`   | `testnet`                             | Network of the attestation registry.                                                              |
| `VERIFIER_REGISTRY_RPC_URL`   | `https://soroban-testnet.stellar.org` | Soroban RPC for the registry network.                                                             |
| `ATTESTATION_REGISTRY_ID`     | empty                                 | Attestation registry `C…` id, checked with `StrKey.isValidContract`. Empty means dry-run.         |
| `VERIFIER_SECRET_KEY`         | empty                                 | The verifier's `S…` signing key. Without it the verifier runs dry and never submits.              |
| `VERIFIER_HANDLE`             | empty                                 | The Signet handle the verifier attests as (`a-z`, `0-9`, `_`, `-`, at most 32).                   |
| `VERIFIER_CONCURRENCY`        | `1`                                   | Rebuilds run at once, 1–8.                                                                        |
| `VERIFIER_REBUILD_TIMEOUT_MS` | `900000`                              | Longest one rebuild may take, at least `60000`.                                                   |
| `VERIFIER_WORK_DIR`           | `<os tmpdir>/signet-verifier`         | Where sources are checked out and built.                                                          |
| `VERIFIER_ARCHIVE_DIR`        | `<VERIFIER_WORK_DIR>/archives`        | Source archives by hash. Looked in first; downloads are kept here.                                |
| `VERIFIER_MAX_ARCHIVE_BYTES`  | `52428800`                            | Largest source archive downloaded, in bytes.                                                      |
| `VERIFIER_GITHUB_TOKEN`       | empty                                 | Token for GitHub's attestation API. Without it GitHub's anonymous rate limit applies.             |
| `VERIFIER_LOG_LEVEL`          | `info`                                | `debug`, `info`, `warn` or `error`.                                                               |
| `VERIFIER_DRY_RUN`            | `false`                               | `true` runs dry even with a secret and a registry id.                                             |
| `VERIFIER_SUBMIT_TOKEN`       | empty                                 | Turns on `POST /submissions` (out-of-band intake) with this bearer token, at least 32 characters. |

`dryRun` is true when `VERIFIER_DRY_RUN=true`, when there is no secret, or when
there is no registry id.

## Source archives

A SEP-58 wasm names its source by `source_sha256`, with or without a
`source_uri`. The verifier looks for `<sha256>.tar.gz`, then `<sha256>.tar`, in
`VERIFIER_ARCHIVE_DIR`, and otherwise downloads an `https:` URI and keeps the
file if its hash matches. stellar-cli names its archives the same way, so
its files can be copied in, which is the only way to supply a source that has no
URI. The download and unpacking limits are in
[`src/source/archive.ts`](src/source/archive.ts). `.zip` is not supported.

## Registration

The registry only accepts a verifier whose key holds a Signet handle. With
`VERIFIER_SECRET_KEY`, `VERIFIER_HANDLE` and `ATTESTATION_REGISTRY_ID` set,
`signet-verifier register` registers it, or moves it to a new handle. At startup
a verifier that would submit exits if its key and handle no longer match.

## Attestations

`submitAttestation` ([`src/chain/attest.ts`](src/chain/attest.ts)) signs one
verdict with the verifier's key and submits it to the registry (#1143). A
verdict the registry already holds from this verifier is not signed again, and a
429, a 5xx or a network failure is retried. A dry run logs the attestation as
`attest.dry_run` and calls no RPC.

What a refusal by the contract does:

| Error                                                                      | Effect                                                      |
| -------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `HandleNotBound`, `VerifierNotRegistered`, `VerifierSuspended`             | The worker stops: no job can succeed. The job stays queued. |
| `TooManyVerifiers`                                                         | The job ends. The hash's index is full.                     |
| `InvalidReason`, `VerdictNotAllowed`, `BundleHashRequired`, `FieldTooLong` | The job ends. This is a verifier bug.                       |

## Out-of-band submissions

Contracts built before SEP-58 carry no build metadata, so someone has to say
where the source is and how it was built (#1153). With `VERIFIER_SUBMIT_TOKEN`
set, the health server accepts `POST /submissions` with
`Authorization: Bearer <token>` and a body of at most 16 KiB:

```json
{
  "wasmHash": "<64 hex>",
  "source": { "repo": "github:<owner>/<repo>", "commit": "<40 hex>" },
  "build": { "image": "<image ref>", "bldopt": ["--optimize"] }
}
```

`source` can instead be `{ "archiveUri": "https://…", "sha256": "<64 hex>" }`.
An accepted submission is queued as an `out_of_band` job and answered `202`
with the job id; the same submission again gets the same id. Each IP gets 10
submissions a minute. Without the token the route does not exist (`404`).

`signet-verifier submit` sends one from the command line, reading the token
from `VERIFIER_SUBMIT_TOKEN`:

```bash
signet-verifier submit --wasm-hash <hex> --repo github:acme/token --commit <sha> \
  --image docker.io/stellar/stellar-cli:23.0.0 --bldopt=--optimize --server https://verifier.example
```

## The secret

The configuration never holds the secret as a field. `loadConfig` returns the
public key and a `signer` that closes over the `Keypair`, so
`JSON.stringify(config)` and the logger cannot print it. A bad secret throws
`VERIFIER_SECRET_KEY is not a valid Stellar secret key` without repeating any
part of the value.

## Logs

One JSON object per line, as the indexer writes them (`src/logger.ts`):
`info` and `debug` to stdout, `warn` and `error` to stderr.

| Message                 | Level | Fields                                                                                         |
| ----------------------- | ----- | ---------------------------------------------------------------------------------------------- |
| `verifier.starting`     | info  | `publicKey`, `handle`, `sourceNetwork`, `registryNetwork`, `registry` (or `(unset)`), `dryRun` |
| `attest.submitted`      | info  | `wasmHash`, `method`, `verdict`, `slug`, `txHash`, `ledger`                                    |
| `attest.unchanged`      | info  | `wasmHash`, `method`, `verdict`, `slug`                                                        |
| `attest.dry_run`        | info  | `submitted` (`false`), `attestation`                                                           |
| `verifier.not_eligible` | error | `wasmHash`, `method`, `verdict`, `slug`, `error`, `detail`                                     |
| `attest.hash_full`      | warn  | `wasmHash`, `method`, `verdict`, `slug`, `detail`                                              |
| `attest.invalid`        | error | `error`, `detail`, `attestation`                                                               |
