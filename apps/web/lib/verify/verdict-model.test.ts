import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VERDICT_FIXED_DISCLAIMER, buildVerdictModel } from './verdict-model.ts';
import { loadVerdictData } from './load-verdict.ts';
import type { VerifyResult } from '../verification/verify.ts';

const HASH = 'c'.repeat(64);
const CONTRACT = 'C' + 'A'.repeat(55);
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
  assert.equal(m.headline, 'Rebuilt from the claimed source, but it does not match the live code');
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

test('code with no build metadata says so, and is not called a failed rebuild', () => {
  const missing = {
    signed: true,
    method: 'Sep58Rebuild',
    result: 'Unreproducible',
    sourceRepo: null,
    reason: { slug: 'sep58_metadata_missing' },
  } as const;
  const m = buildVerdictModel({ wasmHash: HASH, attestations: [missing] });
  assert.equal(m.headline, 'This code does not say where it came from');
  assertNoForbiddenCopy(m);

  const mixed = buildVerdictModel({
    wasmHash: HASH,
    attestations: [missing, { ...missing, reason: { slug: 'build_failed' } }],
  });
  assert.equal(mixed.headline, 'Could not be rebuilt');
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

test('empty attestations yields no verifier has checked this code yet', () => {
  const m = buildVerdictModel({ wasmHash: HASH, attestations: [] });
  assert.equal(m.headline, 'No verifier has checked this code yet');
  assertNoForbiddenCopy(m);
});

test('signed Verified and Mismatch across two verifiers yields Signed checks disagree', () => {
  const m = buildVerdictModel({
    wasmHash: HASH,
    attestations: [
      { signed: true, method: 'Sep58Rebuild', result: 'Verified', sourceRepo: null },
      { signed: true, method: 'Sep58Rebuild', result: 'Mismatch', sourceRepo: null },
    ],
  });
  assert.equal(m.headline, 'Signed checks disagree');
  assertNoForbiddenCopy(m);
});

function stubVerifyResult(wasmHash: string): VerifyResult {
  return {
    ok: true,
    data: {
      wasmHash,
      schemaVersion: '1.0',
      updatedAt: '2026-12-23T00:00:00.000Z',
      registry: { contractId: 'C' + 'R'.repeat(55), network: 'testnet' },
      status: 'verified',
      attestations: [
        {
          verifier: {
            address: 'G' + 'V'.repeat(55),
            handle: 'signet',
            name: 'Signet',
            url: 'https://signet.dev',
          },
          status: 'verified',
          sourceRepo: 'https://github.com/acme/token',
          sourceRev: null,
          buildImage: null,
          processedAt: '2026-12-23T00:00:00.000Z',
          rebuiltHash: null,
          signed: true,
          method: 'Sep58Rebuild',
          result: 'Verified',
          reason: null,
          sourceUri: 'github:acme/token',
          sourceSha256: null,
          bundleHash: null,
          ledger: 100,
          tx: 'tx1',
        },
      ],
      upgradeChecks: [],
      queriedVerifiers: [],
      failedVerifiers: [],
      unverifiedReasons: [],
    },
  };
}

test('loadVerdictData rejects invalid inputs and joins #1162 provenance with #1161 verification', async () => {
  const bad = await loadVerdictData('not-an-address');
  assert.equal(bad.kind, 'invalid');

  const byHash = await loadVerdictData(HASH.toUpperCase(), {
    getVerification: async (h) => stubVerifyResult(h),
    defaultNetwork: 'testnet',
  });
  assert.equal(byHash.kind, 'wasm-hash');
  if (byHash.kind === 'wasm-hash') {
    assert.equal(byHash.provenance, null);
    assert.equal(byHash.wasmHash, HASH);
    assert.equal(byHash.model.headline, 'Rebuilt from source and matched the live code');
  }

  const byContract = await loadVerdictData(CONTRACT, {
    provenanceDeps: {
      findContract: async () => ({
        deployerPubkey: 'G' + 'A'.repeat(55),
        deployTxHash: 'tx0',
        deployedAt: new Date('2026-12-01T00:00:00.000Z'),
        wasmHash: HASH,
        network: 'mainnet',
      }),
      lookupHandle: async () => 'alice',
      liveWasmHash: async () => HASH,
    },
    getVerification: async (h) => stubVerifyResult(h),
    defaultNetwork: 'testnet',
  });
  assert.equal(byContract.kind, 'contract');
  if (byContract.kind === 'contract') {
    assert.equal(byContract.network, 'mainnet');
    assert.equal(byContract.model.network, 'mainnet');
    assert.equal(byContract.wasmHash, HASH);
    assert.equal(byContract.model.headline, 'Rebuilt from source and matched the live code');
  }
});

test('a contract missing here is looked for on the other networks this site can read', async () => {
  const absent = {
    findContract: async () => null,
    lookupHandle: async () => null,
    liveWasmHash: async () => null,
  };
  const deps = {
    provenanceDeps: absent,
    getVerification: async (h: string) => stubVerifyResult(h),
    defaultNetwork: 'testnet' as const,
  };
  const found = await loadVerdictData(CONTRACT, {
    ...deps,
    otherNetworks: async () => [
      { network: 'mainnet', deps: { ...absent, liveWasmHash: async () => HASH } },
    ],
  });
  assert.ok(found.kind === 'contract');
  assert.equal(found.network, 'mainnet');
  assert.equal(found.wasmHash, HASH);
  assert.equal(found.model.network, 'mainnet');

  const nowhere = await loadVerdictData(CONTRACT, { ...deps, otherNetworks: async () => [] });
  assert.ok(nowhere.kind === 'contract');
  assert.equal(nowhere.wasmHash, null);
  assert.equal(nowhere.network, 'testnet');
});
