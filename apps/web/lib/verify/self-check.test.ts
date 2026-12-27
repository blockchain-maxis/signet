import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildSelfCheck, type SelfCheckInput } from './self-check.ts';

const ADDRESS = `C${'A'.repeat(55)}`;
const REGISTRY = `C${'B'.repeat(55)}`;
const HASH = 'ab'.repeat(32);
const signed = {
  signed: true,
  method: 'Sep58Rebuild',
  sourceUri: 'github:o/r',
  sourceSha256: 'cd'.repeat(32),
  buildImage: 'img@sha256:ee',
};
const input: SelfCheckInput = {
  address: ADDRESS,
  network: 'mainnet',
  wasmHash: HASH,
  registry: { contractId: REGISTRY, network: 'testnet' },
  attestations: [signed],
};

test('prints the commands for a contract with a signed rebuild', () => {
  const steps = buildSelfCheck(input);
  assert.deepEqual(
    steps.flatMap((s) => s.commands),
    [
      `stellar contract fetch --id ${ADDRESS} --network mainnet --out-file contract.wasm`,
      `sha256sum contract.wasm   # expect ${HASH}`,
      `stellar contract invoke --id ${REGISTRY} --network testnet --source-account <your-key> --send=no -- get --wasm_hash ${HASH}`,
    ],
  );
  assert.deepEqual(
    steps[2]!.facts.map((f) => f.value),
    [signed.sourceUri, signed.sourceSha256, signed.buildImage],
  );
});

test('a wasm-hash page skips the fetch', () => {
  const steps = buildSelfCheck({ ...input, address: null });
  assert.equal(steps.length, 2);
  assert.match(steps[0]!.commands[0]!, /contract invoke/);
});

test('no rebuild step without a signed SEP-58 attestation', () => {
  for (const attestations of [[], [{ ...signed, signed: false }]]) {
    assert.equal(buildSelfCheck({ ...input, attestations }).length, 2);
  }
});

test('an unknown hash is not invented', () => {
  const steps = buildSelfCheck({ ...input, wasmHash: null, registry: null, attestations: [] });
  assert.deepEqual(steps[0]!.commands.at(-1), 'sha256sum contract.wasm');
});
