import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StrKey } from '@stellar/stellar-sdk';
import { parseVerifyInput } from './parse-input.ts';

const VALID_CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));
const VALID_WALLET = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9));
const BAD_CHECKSUM_CONTRACT =
  VALID_CONTRACT.slice(0, -1) + (VALID_CONTRACT.endsWith('A') ? 'B' : 'A');

test('valid C… contract ID passes checksum validation', () => {
  assert.deepEqual(parseVerifyInput(VALID_CONTRACT), {
    kind: 'contract',
    value: VALID_CONTRACT,
  });
});

test('C… with bad checksum is rejected', () => {
  const res = parseVerifyInput(BAD_CHECKSUM_CONTRACT);
  assert.equal(res.kind, 'invalid');
});

test('upper- and lower-case 64-hex hashes normalize to lowercase', () => {
  const lower = 'a1b2c3d4'.repeat(8);
  assert.deepEqual(parseVerifyInput(lower), { kind: 'wasm_hash', value: lower });
  assert.deepEqual(parseVerifyInput(lower.toUpperCase()), { kind: 'wasm_hash', value: lower });
});

test('63-char hex string is rejected', () => {
  const res = parseVerifyInput('a'.repeat(63));
  assert.equal(res.kind, 'invalid');
});

test('Stellar Expert URL extracts the contract ID', () => {
  const res = parseVerifyInput(
    `https://stellar.expert/explorer/public/contract/${VALID_CONTRACT}`,
  );
  assert.deepEqual(res, { kind: 'contract', value: VALID_CONTRACT });
});

test('URL with no contract ID is rejected', () => {
  const res = parseVerifyInput('https://stellar.expert/explorer/public/asset/XLM');
  assert.equal(res.kind, 'invalid');
});

test('G… wallet address returns wallet kind', () => {
  assert.deepEqual(parseVerifyInput(VALID_WALLET), {
    kind: 'wallet',
    value: VALID_WALLET,
  });
});

test('empty string returns empty kind and padded input trims whitespace and quotes', () => {
  assert.deepEqual(parseVerifyInput('   '), { kind: 'empty' });
  assert.deepEqual(parseVerifyInput(`  "${VALID_CONTRACT}"  `), {
    kind: 'contract',
    value: VALID_CONTRACT,
  });
});

test('round-trips arbitrary StrKey.encodeContract values', () => {
  for (let i = 0; i < 16; i++) {
    const id = StrKey.encodeContract(Buffer.alloc(32, i + 1));
    assert.deepEqual(parseVerifyInput(id), { kind: 'contract', value: id });
  }
});
