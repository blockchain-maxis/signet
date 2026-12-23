import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scopedId } from './cursor-id';

test('keeps testnet ids and prefixes other networks', () => {
  assert.equal(scopedId('testnet', 'main'), 'main');
  assert.equal(scopedId('mainnet', 'main'), 'mainnet:main');
});
