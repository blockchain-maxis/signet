import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAttestationKeyDescriptors,
  pageAllVerifiers,
  splitFootprintBatches,
} from './keepalive-attestation.mjs';

test('two verifiers and one hash with three records produce exact key set', () => {
  const hash = 'aa'.repeat(32);
  const keys = buildAttestationKeyDescriptors({
    verifiers: ['GV1', 'GV2'],
    hashes: [hash],
    recordsByHash: {
      [hash]: [
        { verifier: 'GV1', method: 'Sep58Rebuild' },
        { verifier: 'GV1', method: 'Sep55Attestation' },
        { verifier: 'GV2', method: 'Sep58Rebuild' },
      ],
    },
  });
  // 1 Instance + 2*2 verifier keys + 1 Index + 3 Record = 9 keys
  assert.equal(keys.length, 9);
  assert.deepEqual(keys[0], { variant: 'Instance', args: [] });
  assert.deepEqual(keys[1], { variant: 'VerifierAt', args: [0] });
  assert.deepEqual(keys[2], { variant: 'Verifier', args: ['GV1'] });
  assert.deepEqual(keys[5], { variant: 'Index', args: [hash] });
  assert.equal(keys.filter((k) => k.variant === 'Record').length, 3);
});

test('paging stops at end of verifier list', async () => {
  const items = Array.from({ length: 12 }, (_, i) => `GV${i}`);
  const calls = [];
  const all = await pageAllVerifiers(async (start, limit) => {
    calls.push([start, limit]);
    return items.slice(start, start + limit);
  }, 10);
  assert.equal(all.length, 12);
  assert.deepEqual(calls, [
    [0, 10],
    [10, 10],
  ]);
});

test('footprint exceeding batch size splits into two transactions', () => {
  const keys = Array.from({ length: 5 }, (_, i) => ({ variant: 'Index', args: [i] }));
  const batches = splitFootprintBatches(keys, 3);
  assert.equal(batches.length, 2);
  assert.equal(batches[0].length, 3);
  assert.equal(batches[1].length, 2);
});
