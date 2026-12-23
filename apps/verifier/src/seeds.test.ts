import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSeeds } from './seeds';

const file = {
  version: 1,
  network: 'mainnet',
  source: 'note',
  entries: [{ wasmHash: 'a'.repeat(64) }],
};

test('accepts a valid file', () => {
  assert.equal(parseSeeds(file).entries.length, 1);
});

test('rejects bad entries', () => {
  for (const entries of [
    [{}],
    [{ wasmHash: 'xyz' }],
    [{ contractId: `C${'A'.repeat(55)}`, wasmHash: 'a'.repeat(64) }],
    [file.entries[0], file.entries[0]],
  ]) {
    assert.throws(() => parseSeeds({ ...file, entries }), /Invalid seed file/);
  }
});
