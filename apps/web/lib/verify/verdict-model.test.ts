import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VERDICT_FIXED_DISCLAIMER, buildVerdictModel } from './verdict-model.ts';

const HASH = 'c'.repeat(64);
const FORBIDDEN = /approved|safe to use|audited|score/i;

function assertNoForbiddenCopy(model: ReturnType<typeof buildVerdictModel>) {
  assert.equal(FORBIDDEN.test(model.headline), false, model.headline);
  assert.equal(FORBIDDEN.test(model.explanation), false, model.explanation);
  assert.equal(model.disclaimer, VERDICT_FIXED_DISCLAIMER);
}

test('SEP-58 signed Verified sets the rebuild headline', () => {
  const m = buildVerdictModel({
    wasmHash: HASH,
    attestations: [{ signed: true, method: 'Sep58Rebuild', result: 'Verified', sourceRepo: null }],
  });
  assert.equal(m.headline, 'Rebuilt from source and matched the live code');
  assertNoForbiddenCopy(m);
});

test('only SEP-55 signed Verified names the repo and notes not independently rebuilt', () => {
  const m = buildVerdictModel({
    wasmHash: HASH,
    attestations: [
      {
        signed: true,
        method: 'Sep55Attestation',
        result: 'Verified',
        sourceRepo: 'https://github.com/acme/token',
      },
    ],
  });
  assert.equal(
    m.headline,
    'Built by a GitHub workflow in https://github.com/acme/token. Not independently rebuilt',
  );
  assertNoForbiddenCopy(m);
});

test('OutOfBand signed Verified uses the submitted-separately headline', () => {
  const m = buildVerdictModel({
    wasmHash: HASH,
    attestations: [{ signed: true, method: 'OutOfBand', result: 'Verified', sourceRepo: null }],
  });
  assert.equal(m.headline, 'Source submitted separately and rebuilt to match');
  assertNoForbiddenCopy(m);
});

test('signed Mismatch uses the mismatch headline', () => {
  const m = buildVerdictModel({
    wasmHash: HASH,
    attestations: [{ signed: true, method: 'Sep58Rebuild', result: 'Mismatch', sourceRepo: null }],
  });
  assert.equal(
    m.headline,
    'Rebuilt from the claimed source, but it does not match the live code',
  );
  assertNoForbiddenCopy(m);
});

test('Unreproducible uses could not be rebuilt', () => {
  const m = buildVerdictModel({
    wasmHash: HASH,
    attestations: [
      { signed: true, method: 'Sep58Rebuild', result: 'Unreproducible', sourceRepo: null },
    ],
  });
  assert.equal(m.headline, 'Could not be rebuilt');
  assertNoForbiddenCopy(m);
});

test('signed Verified and Mismatch disagree (two verifiers or one verifier two methods)', () => {
  const m = buildVerdictModel({
    wasmHash: HASH,
    attestations: [
      { signed: true, method: 'Sep58Rebuild', result: 'Mismatch', sourceRepo: null },
      { signed: true, method: 'Sep55Attestation', result: 'Verified', sourceRepo: null },
    ],
  });
  assert.equal(m.headline, 'Signed checks disagree');
  assertNoForbiddenCopy(m);
});

test('strongest Verified method (SEP-58 over SEP-55) sets the headline when signed checks agree', () => {
  const m = buildVerdictModel({
    wasmHash: HASH,
    attestations: [
      { signed: true, method: 'Sep55Attestation', result: 'Verified', sourceRepo: null },
      { signed: true, method: 'Sep58Rebuild', result: 'Verified', sourceRepo: null },
    ],
  });
  assert.equal(m.headline, 'Rebuilt from source and matched the live code');
  assertNoForbiddenCopy(m);
});

test('unsigned-only attestation yields no verifier has checked this code yet', () => {
  const m = buildVerdictModel({
    wasmHash: HASH,
    attestations: [{ signed: false, method: 'Sep58Rebuild', result: 'Verified', sourceRepo: null }],
  });
  assert.equal(m.headline, 'No verifier has checked this code yet');
  assertNoForbiddenCopy(m);
});
