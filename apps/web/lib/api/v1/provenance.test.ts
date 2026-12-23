import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contractProvenance, type ProvenanceDeps } from './provenance.ts';

const row = {
  deployerPubkey: 'G1',
  deployTxHash: 't',
  deployedAt: new Date(0),
  wasmHash: 'aa',
  network: 'testnet',
};
const deps = (over: Partial<ProvenanceDeps> = {}): ProvenanceDeps => ({
  findContract: async () => row,
  lookupHandle: async () => 'ada',
  liveWasmHash: async () => 'bb',
  ...over,
});

test('joins deployer, handle and the live hash', async () => {
  const result = await contractProvenance('C1', deps());
  assert.equal(result?.deployer?.handle, 'ada');
  assert.equal(result?.wasmHash, 'bb');
  assert.equal(result?.upgradedSinceIndexed, true);
});

test('does not claim "unchanged" when the live read fails', async () => {
  const result = await contractProvenance(
    'C1',
    deps({
      liveWasmHash: async () => {
        throw new Error('rpc');
      },
    }),
  );
  assert.equal(result?.upgradedSinceIndexed, null);
  assert.equal(result?.wasmHash, 'aa');
});

test('is null when nothing is known', async () => {
  const nothing = deps({ findContract: async () => null, liveWasmHash: async () => null });
  assert.equal(await contractProvenance('C1', nothing), null);
});
