import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ATTESTATION_REASONS } from '@signet/types';
import { GET, HEAD, OPTIONS } from '../../app/api/v1/verify/[wasmHash]/route.ts';
import { CLOSED_UNVERIFIED_REASONS, deriveSourceRepoAndRev, getVerification } from './verify.ts';
import type { AttestationSource, SourceRecord } from './source.ts';

const HASH = 'a'.repeat(64);
const baseRec = (overrides: Partial<SourceRecord> = {}): SourceRecord => ({
  verifier: { name: 'V1', url: 'https://v1.test', handle: 'v1', address: 'GV1' },
  signed: true,
  method: 'Sep58Rebuild',
  result: 'Verified',
  reasonCode: 0,
  sourceUri: 'github:org/repo',
  sourceSha256: null,
  buildImage: 'docker.io/stellar/stellar-cli@sha256:1234',
  bundleHash: null,
  rebuiltHash: null,
  processedAt: '2026-12-22T12:00:00.000Z',
  ledger: 100,
  tx: 'tx1',
  ...overrides,
});

const source = (
  id: string,
  kind: 'onchain' | 'reported',
  records: SourceRecord[] | (() => Promise<SourceRecord[]>),
): AttestationSource => ({
  id,
  kind,
  name: id,
  registry: kind === 'onchain' ? { contractId: 'CREG', network: 'testnet' } : null,
  forWasm: typeof records === 'function' ? records : async () => records,
});

test('two signed Verified records produce verified status', async () => {
  const res = await getVerification(HASH, {
    sources: [
      source('onchain', 'onchain', [
        baseRec({ tx: 'tx1' }),
        baseRec({
          verifier: { name: 'V2', url: null, handle: 'v2', address: 'GV2' },
          tx: 'tx2',
        }),
      ]),
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.status, 'verified');
  assert.equal(res.data.attestations.length, 2);
});

test('one verifier with Sep58Rebuild and Sep55Attestation gives two attestation items', async () => {
  const res = await getVerification(HASH, {
    sources: [
      source('onchain', 'onchain', [
        baseRec({ method: 'Sep58Rebuild' }),
        baseRec({ method: 'Sep55Attestation' }),
      ]),
    ],
  });
  assert.equal(res.data.attestations.length, 2);
  assert.deepEqual(
    res.data.attestations.map((a) => a.method),
    ['Sep58Rebuild', 'Sep55Attestation'],
  );
});

test('deriveSourceRepoAndRev handles github:, codeload, and generic https URLs', () => {
  assert.deepEqual(deriveSourceRepoAndRev('github:acme/token'), {
    sourceRepo: 'https://github.com/acme/token',
    sourceRev: null,
  });
  const commit = 'c19abee5b9be4f49e0cda9057e87d343e5dcc095';
  assert.deepEqual(deriveSourceRepoAndRev(`github:acme/token@${commit}`), {
    sourceRepo: 'https://github.com/acme/token',
    sourceRev: commit,
  });
  assert.deepEqual(deriveSourceRepoAndRev('github:acme/token@main'), {
    sourceRepo: null,
    sourceRev: null,
  });
  assert.deepEqual(
    deriveSourceRepoAndRev('https://codeload.github.com/acme/token/tar.gz/deadbeef'),
    {
      sourceRepo: 'https://github.com/acme/token',
      sourceRev: 'deadbeef',
    },
  );
  assert.deepEqual(deriveSourceRepoAndRev('https://example.com/src.tar.gz'), {
    sourceRepo: null,
    sourceRev: null,
  });
});

test('Verified plus Mismatch yields mismatched', async () => {
  const res = await getVerification(HASH, {
    sources: [
      source('onchain', 'onchain', [
        baseRec({ result: 'Verified' }),
        baseRec({ result: 'Mismatch', reasonCode: 205, rebuiltHash: 'b'.repeat(64) }),
      ]),
    ],
  });
  assert.equal(res.data.status, 'mismatched');
  assert.equal(res.data.attestations[1]?.rebuiltHash, 'b'.repeat(64));
  assert.ok(res.data.unverifiedReasons.includes('rebuild_hash_mismatch'));
});

test('failed reported source stays 200 and appears in failedVerifiers; failed onchain source returns 503', async () => {
  const repFail = await getVerification(HASH, {
    sources: [
      source('onchain', 'onchain', []),
      source('rep', 'reported', async () => {
        throw new Error('boom');
      }),
    ],
  });
  assert.equal(repFail.ok, true);
  assert.equal(repFail.data.failedVerifiers[0]?.id, 'rep');
  assert.equal(repFail.data.failedVerifiers[0]?.reason, 'unavailable');

  const onChainFail = await getVerification(HASH, {
    sources: [
      source('onchain', 'onchain', async () => {
        throw new Error('down');
      }),
      source('rep', 'reported', [baseRec({ signed: false })]),
    ],
  });
  assert.equal(onChainFail.ok, false);
  if (!onChainFail.ok) assert.equal(onChainFail.status, 503);
});

test('UpgradeCheck stays in upgradeChecks and reported-only yields only_unsigned_reports', async () => {
  const res = await getVerification(HASH, {
    sources: [
      source('onchain', 'onchain', [baseRec({ method: 'UpgradeCheck', result: 'Passed' })]),
      source('rep', 'reported', [baseRec({ signed: false })]),
    ],
  });
  assert.equal(res.data.upgradeChecks.length, 1);
  assert.equal(res.data.attestations.length, 1);
  assert.equal(res.data.status, 'unverified');
  assert.ok(res.data.unverifiedReasons.includes('only_unsigned_reports'));
  assert.ok(CLOSED_UNVERIFIED_REASONS.has('only_unsigned_reports'));
});

test('Unreproducible with reason code 2xx carries the #1129 slug and every unverifiedReason is known', async () => {
  const knownSlugs = new Set([
    ...CLOSED_UNVERIFIED_REASONS,
    ...ATTESTATION_REASONS.map((r) => r.slug),
  ]);

  const res = await getVerification(HASH, {
    sources: [
      source('onchain', 'onchain', [baseRec({ result: 'Unreproducible', reasonCode: 201 })]),
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.status, 'unverified');
  assert.equal(res.data.attestations[0]?.reason?.code, 201);
  assert.ok(res.data.attestations[0]?.reason?.slug);
  assert.ok(res.data.unverifiedReasons.includes(res.data.attestations[0]!.reason!.slug));

  for (const slug of res.data.unverifiedReasons) {
    assert.ok(knownSlugs.has(slug), `unknown unverifiedReason slug: ${slug}`);
  }
});

test('route /api/v1/verify/[wasmHash] handles 400, HEAD, and OPTIONS through withV1', async () => {
  const bad = await GET(new Request('http://localhost/api/v1/verify/not-a-hash'));
  assert.equal(bad.status, 400);
  assert.equal(bad.headers.get('cache-control'), 'no-store');
  const badBody = (await bad.json()) as {
    error: { code: string; details?: { parameter?: string } };
  };
  assert.equal(badBody.error.code, 'bad_request');
  assert.equal(badBody.error.details?.parameter, 'wasmHash');

  const headRes = await HEAD(
    new Request(`http://localhost/api/v1/verify/${HASH}`, { method: 'HEAD' }),
  );
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('cache-control'), 'no-store');
  assert.equal(await headRes.text(), '');

  const optRes = await OPTIONS(
    new Request(`http://localhost/api/v1/verify/${HASH}`, { method: 'OPTIONS' }),
  );
  assert.equal(optRes.status, 204);
});
