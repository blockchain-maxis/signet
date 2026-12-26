import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ATTESTATION_REASONS, reasonBySlug } from '@signet/types';
import {
  WORKER_CONDITION_SLUGS,
  toAttestation,
  toContractAttestation,
} from './outcome.js';

const HASH = 'a1'.repeat(32);

test('every worker condition maps to a slug in ATTESTATION_REASONS', () => {
  const known = new Set(ATTESTATION_REASONS.map((r) => r.slug));
  for (const [condition, slug] of Object.entries(WORKER_CONDITION_SLUGS)) {
    assert.equal(known.has(slug), true, `${condition} -> "${slug}" missing from ATTESTATION_REASONS`);
    const entry = reasonBySlug(slug);
    assert.ok(entry, `reasonBySlug("${slug}") returned undefined`);
    const out = toAttestation({
      method: 'Sep58Rebuild',
      verdict: 'Unreproducible',
      slug,
      evidence: {},
    });
    assert.equal(out.reason, entry.code);
    assert.ok(out.reason > 0);
  }
});

test('Verified gives reason 0 and matches each method field mapping', () => {
  const sep58 = toAttestation({
    method: 'Sep58Rebuild',
    verdict: 'Verified',
    evidence: {
      sourceUri: 'https://example.com/src.tar.gz',
      sourceSha256: 'aa'.repeat(32),
      buildImage: 'docker.io/stellar/stellar-cli@sha256:' + '1'.repeat(64),
    },
  });
  assert.equal(sep58.reason, 0);
  assert.equal(sep58.source_uri, 'https://example.com/src.tar.gz');
  assert.equal(sep58.source_sha256, 'aa'.repeat(32));
  assert.equal(sep58.bundle_hash, null);

  const sep55 = toAttestation({
    method: 'Sep55Attestation',
    verdict: 'Verified',
    evidence: {
      sourceUri: 'github:acme/token',
      commit: 'f'.repeat(40),
      sourceSha256: 'bb'.repeat(32),
      buildImage: 'ignored',
    },
  });
  assert.equal(sep55.reason, 0);
  assert.equal(sep55.source_uri, `github:acme/token@${'f'.repeat(40)}`);
  assert.equal(sep55.source_sha256, null);
  assert.equal(sep55.build_image, '');
  assert.equal(sep55.bundle_hash, null);

  const oob = toAttestation({
    method: 'OutOfBand',
    verdict: 'Verified',
    evidence: {
      sourceUri: 'https://codeload.github.com/acme/token/tar.gz/deadbeef',
      sourceSha256: 'cc'.repeat(32),
      buildImage: 'docker.io/stellar/stellar-cli@sha256:' + '2'.repeat(64),
    },
  });
  assert.equal(oob.reason, 0);
  assert.equal(oob.source_uri, 'https://codeload.github.com/acme/token/tar.gz/deadbeef');
  assert.equal(oob.source_sha256, 'cc'.repeat(32));
  assert.equal(oob.bundle_hash, null);

  const contractAtt = toContractAttestation(HASH, {
    method: 'Sep58Rebuild',
    verdict: 'Verified',
    evidence: {
      sourceUri: '',
      sourceSha256: 'aa'.repeat(32),
      buildImage: 'docker.io/stellar/stellar-cli@sha256:' + '1'.repeat(64),
    },
  });
  assert.equal(contractAtt.reason, 0);
  assert.equal(contractAtt.method.tag, 'Sep58Rebuild');
  assert.equal(contractAtt.result.tag, 'Verified');
  assert.equal(contractAtt.wasm_hash.toString('hex'), HASH);
  assert.equal(contractAtt.bundle_hash, undefined);
});

test('Mismatch without a slug or with an unknown slug throws', () => {
  assert.throws(() =>
    toAttestation({ method: 'Sep58Rebuild', verdict: 'Mismatch', evidence: {} }),
  );
  assert.throws(() =>
    toAttestation({
      method: 'Sep58Rebuild',
      verdict: 'Mismatch',
      slug: 'invented_local_slug',
      evidence: {},
    }),
  );
});

test('300-byte source_uri or build_image is rejected before encoding', () => {
  assert.throws(() =>
    toAttestation({
      method: 'OutOfBand',
      verdict: 'Verified',
      evidence: { sourceUri: 'https://example.com/' + 'a'.repeat(300) },
    }),
  );
  assert.throws(() =>
    toAttestation({
      method: 'Sep58Rebuild',
      verdict: 'Verified',
      evidence: { buildImage: 'docker.io/stellar/' + 'b'.repeat(300) },
    }),
  );
});
