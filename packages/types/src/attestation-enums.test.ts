import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  attestationMethodFromDb,
  attestationVariantToDb,
  attestationVerdictFromDb,
} from './attestation-enums.ts';
import { ATTESTATION_METHODS, ATTESTATION_VERDICTS } from './attestation-reasons.ts';

test('every method and verdict has the text the database check allows', () => {
  assert.deepEqual(ATTESTATION_METHODS.map(attestationVariantToDb), [
    'sep58_rebuild',
    'sep55_attestation',
    'out_of_band',
    'upgrade_check',
  ]);
  assert.deepEqual(ATTESTATION_VERDICTS.map(attestationVariantToDb), [
    'verified',
    'mismatch',
    'unreproducible',
    'error',
    'passed',
    'failed',
  ]);
});

test('the text maps back, and unknown text maps to nothing', () => {
  for (const m of ATTESTATION_METHODS) {
    assert.equal(attestationMethodFromDb(attestationVariantToDb(m)), m);
  }
  for (const v of ATTESTATION_VERDICTS) {
    assert.equal(attestationVerdictFromDb(attestationVariantToDb(v)), v);
  }
  assert.equal(attestationMethodFromDb('Sep58Rebuild'), undefined);
  assert.equal(attestationVerdictFromDb('sep58_rebuild'), undefined);
});
