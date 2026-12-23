import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ATTESTATION_REASONS } from '@signet/types';

import { CLOSED_UNVERIFIED_REASONS } from '../verification/verify.ts';
import {
  PAGE_REASON_COPY,
  RECORD_REASON_COPY,
  VERIFIER_ERROR_SENTENCE,
  pageReason,
  recordReason,
} from './reasons.ts';

test('every on-chain reason code has copy', () => {
  for (const { slug } of ATTESTATION_REASONS) {
    assert.ok(RECORD_REASON_COPY[slug], `no copy for ${slug}`);
  }
});

test('every page-level reason has copy', () => {
  for (const slug of CLOSED_UNVERIFIED_REASONS) {
    assert.ok(pageReason(slug), `no copy for ${slug}`);
  }
});

test('a known code shows the shared sentence and the raw code', () => {
  const note = recordReason('Unreproducible', { code: 201, slug: 'sep58_metadata_missing' });
  assert.equal(note?.text, ATTESTATION_REASONS.find((r) => r.code === 201)?.text);
  assert.equal(note?.code, '201 sep58_metadata_missing');
  assert.ok(note?.action);
});

test('an unknown code falls back and keeps the number', () => {
  const note = recordReason('Mismatch', { code: 999, slug: 'internal_error' });
  assert.equal(note?.text, 'The verifier gave reason code 999.');
  assert.equal(note?.code, '999');
  assert.equal(note?.action, null);
});

test('an Error result says the verifier failed', () => {
  const note = recordReason('Error', { code: 103, slug: 'internal_error' });
  assert.ok(note?.text.startsWith(VERIFIER_ERROR_SENTENCE));
});

test('no reason gives no note', () => {
  assert.equal(recordReason('Verified', null), null);
  assert.equal(pageReason('sep58_metadata_missing'), null);
});

test('no sentence accuses anyone', () => {
  const sentences = [
    ...ATTESTATION_REASONS.map((r) => r.text),
    ...Object.values(RECORD_REASON_COPY).map((c) => c.action),
    ...Object.values(PAGE_REASON_COPY).flatMap((c) => [c.text, c.action]),
    VERIFIER_ERROR_SENTENCE,
  ];
  for (const sentence of sentences) {
    assert.doesNotMatch(sentence, /fake|malicious|scam|fraud/i);
  }
});
