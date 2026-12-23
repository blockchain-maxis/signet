import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LIMITS } from './rate-limit-policy.ts';

test('verification routes get smaller anonymous budgets than plain reads', () => {
  assert.equal(LIMITS.v1Verify, 30);
  assert.equal(LIMITS.v1Evidence, 6);
  assert.ok(LIMITS.v1Evidence < LIMITS.v1Verify && LIMITS.v1Verify < LIMITS.v1Read);
});
