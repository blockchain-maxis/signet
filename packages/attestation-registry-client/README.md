# @signet/attestation-registry-client

Typed TypeScript client for the
[attestation registry](../contracts/attestation-registry) contract, generated
from its wasm. Private to this workspace.

There is no contract id in here. Pass the deployment's, which is
`ATTESTATION_REGISTRY_ID` in our services.

## Read `get`

A read is a simulation. It needs no key, no signature and no fee.

```ts
import { Client } from '@signet/attestation-registry-client';

const registry = new Client({
  contractId: process.env.ATTESTATION_REGISTRY_ID!,
  networkPassphrase: 'Test SDF Network ; September 2015',
  rpcUrl: 'https://soroban-testnet.stellar.org',
});

const { result: records } = await registry.get({
  wasm_hash: Buffer.from(wasmHashHex, 'hex'),
});
for (const { handle, attestation } of records) {
  console.log(handle, attestation.method.tag, attestation.result.tag);
}
```

An unknown hash gives an empty array. A failed simulation throws when `result`
is read, so do not turn an error into "no attestations".

**An unset `source_sha256` or `bundle_hash` is `null`**, although the generated
type says `undefined`. Compare with `== null`.

`list` and `list_verifiers` can fail in the contract (`PageTooLarge`), so their
`result` is a `Result`: call `result.unwrap()`, or check `result.isErr()`.

## Sign `attest`

The verifier signs, so the client needs its public key and a signer.

```ts
import { Client, Keypair, contract } from '@signet/attestation-registry-client';

const networkPassphrase = 'Test SDF Network ; September 2015';
const verifier = Keypair.fromSecret(verifierSecret);
const registry = new Client({
  contractId: process.env.ATTESTATION_REGISTRY_ID!,
  networkPassphrase,
  rpcUrl: 'https://soroban-testnet.stellar.org',
  publicKey: verifier.publicKey(),
  ...contract.basicNodeSigner(verifier, networkPassphrase),
});

const tx = await registry.attest({
  verifier: verifier.publicKey(),
  att: {
    wasm_hash: Buffer.from(wasmHashHex, 'hex'),
    method: { tag: 'Sep58Rebuild', values: undefined },
    result: { tag: 'Verified', values: undefined },
    source_uri: 'https://example.com/source.tar.gz',
    source_sha256: Buffer.from(sourceSha256Hex, 'hex'),
    build_image: 'docker.io/stellar/stellar-cli@sha256:...',
    reason: 0,
    bundle_hash: undefined,
  },
});
tx.result.unwrap(); // the simulation's answer, before anything is sent
const sent = await tx.signAndSend();
sent.result.unwrap();
```

`undefined` is an unset `Option`. The rules for `att` are on `attest` in the
[contract source](../contracts/attestation-registry/src/lib.rs).

## Regenerate

`package.json`, `tsconfig.json` and `src/index.ts` are generated, along with
[`spec.json`](../contracts/attestation-registry/spec.json). Change the script,
not the files. It needs stellar-cli 25.2.0, the version CI uses.

```bash
(cd packages/contracts && stellar contract build)
node scripts/generate-attestation-bindings.mjs
```

Do this after any change to the contract's interface **or its doc comments**,
which are part of the spec. CI runs the script with `--check` and fails when the
committed files are out of date.

The script changes three things in what stellar-cli writes: the package metadata
(name, `private`, the repo's `@stellar/stellar-sdk`), type-only imports, and the
constructor. The last two let Node run the file without a build step.
