import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ATTESTATION_ERROR_MESSAGES } from './attestation-errors.ts';

test('every code from 1 to 16 has a message, and no other code does', () => {
  const codes = Object.keys(ATTESTATION_ERROR_MESSAGES).map(Number);
  assert.deepEqual(
    codes,
    Array.from({ length: 16 }, (_, i) => i + 1),
  );
});

test('every message is one sentence, and no two are the same', () => {
  const messages = Object.values(ATTESTATION_ERROR_MESSAGES);
  for (const message of messages) {
    assert.match(message ?? '', /^[A-Z0-9][^.]+\.$/);
  }
  assert.equal(new Set(messages).size, messages.length);
});

test('an unknown code has no message', () => {
  assert.equal(ATTESTATION_ERROR_MESSAGES[0], undefined);
  assert.equal(ATTESTATION_ERROR_MESSAGES[17], undefined);
});
