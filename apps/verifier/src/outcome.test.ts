import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REASON_CODES, toAttestation } from './outcome.ts';

test('Verified gives reason 0 and respects method field mapping', () => {
  const sep58 = toAttestation({
    method: 'Sep58Rebuild',
    verdict: 'Verified',
    evidence: {
      sourceUri: 'https://example.com/src.tar.gz',
      sourceSha256: 'aa'.repeat(32),
      buildImage: 'docker.io/stellar/stellar-cli@sha256:1234',
    },
  });
  assert.equal(sep58.reason, 0);
  assert.equal(sep58.source_sha256, 'aa'.repeat(32));
  assert.equal(sep58.bundle_hash, null);

  const sep55 = toAttestation({
    method: 'Sep55Attestation',
    verdict: 'Verified',
    evidence: {
      sourceUri: 'github:acme/token',
      sourceSha256: 'bb'.repeat(32),
      buildImage: 'ignored',
    },
  });
  assert.equal(sep55.source_sha256, null);
  assert.equal(sep55.build_image, '');

  const oob = toAttestation({
    method: 'OutOfBand',
    verdict: 'Verified',
    evidence: {
      sourceUri: 'https://codeload.github.com/acme/token/tar.gz/deadbeef',
      sourceSha256: 'cc'.repeat(32),
      buildImage: 'docker.io/stellar/stellar-cli@sha256:5678',
    },
  });
  assert.equal(oob.source_uri, 'https://codeload.github.com/acme/token/tar.gz/deadbeef');
  assert.equal(oob.source_sha256, 'cc'.repeat(32));
});

test('Mismatch without a slug throws', () => {
  assert.throws(() =>
    toAttestation({ method: 'Sep58Rebuild', verdict: 'Mismatch', evidence: {} }),
  );
});

test('300-byte source_uri is rejected before encoding', () => {
  assert.throws(() =>
    toAttestation({
      method: 'OutOfBand',
      verdict: 'Verified',
      evidence: { sourceUri: 'https://example.com/' + 'a'.repeat(300) },
    }),
  );
});

test('every mapped reason slug resolves to a non-zero code', () => {
  for (const slug of Object.keys(REASON_CODES)) {
    const out = toAttestation({
      method: 'Sep58Rebuild',
      verdict: 'Unreproducible',
      slug,
      evidence: {},
    });
    assert.ok(out.reason > 0);
  }
});
