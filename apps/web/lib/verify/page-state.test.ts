import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  describeAsked,
  describeNotFound,
  selectPresence,
  selectVerdictState,
  type VerificationAnswer,
} from './page-state.ts';

const REGISTRY = { contractId: 'C' + 'A'.repeat(55), network: 'testnet' };

function answer(over: Partial<VerificationAnswer['data']> = {}, ok = true): VerificationAnswer {
  return {
    ok,
    data: {
      registry: REGISTRY,
      attestations: [],
      queriedVerifiers: [{}],
      failedVerifiers: [],
      ...over,
    },
  };
}

test('a failed live read is unavailable, whether or not the contract is indexed', () => {
  assert.equal(selectPresence('unread', false), 'unavailable');
  assert.equal(selectPresence('unread', true), 'unavailable');
});

test('only a contract neither the network nor the index has is not found', () => {
  assert.equal(selectPresence('not-found', false), 'not-found');
  assert.equal(selectPresence('not-found', true), 'present');
  assert.equal(selectPresence(undefined, false), 'present');
});

test('a failed check is unavailable even when it carries signed records', () => {
  const partial = answer({ attestations: [{ signed: true }] }, false);
  assert.equal(selectVerdictState(partial), 'unavailable');
});

test('nothing to check is not the same as checked by nobody', () => {
  assert.equal(selectVerdictState(null), 'not-checkable');
  assert.equal(selectVerdictState(answer({ registry: null })), 'not-checkable');
  assert.equal(selectVerdictState(answer()), 'never-checked');
});

test('an unsigned report is not a verdict', () => {
  assert.equal(selectVerdictState(answer({ attestations: [{ signed: false }] })), 'never-checked');
  assert.equal(selectVerdictState(answer({ attestations: [{ signed: true }] })), 'verdict');
});

test('says how many verifiers were asked, and how many did not answer', () => {
  assert.equal(describeAsked(answer().data), '1 verifier was asked.');
  assert.equal(
    describeAsked(answer({ queriedVerifiers: [{}, {}, {}] }).data),
    '3 verifiers were asked.',
  );
  assert.equal(
    describeAsked(answer({ queriedVerifiers: [{}, {}], failedVerifiers: [{}] }).data),
    '2 verifiers were asked, and 1 did not answer.',
  );
});

test('the 404 names the network for a contract ID, and says so when it is not one', () => {
  const id = 'C' + 'A'.repeat(55);
  assert.equal(describeNotFound(id, 'Testnet'), 'No contract with this ID exists on Testnet');
  for (const bad of ['nope', '', undefined, [id]]) {
    assert.equal(describeNotFound(bad, 'Testnet'), 'This is not a contract ID or a WASM hash');
  }
});
