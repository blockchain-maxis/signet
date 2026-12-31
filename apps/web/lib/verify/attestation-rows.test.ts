import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSignatureRows,
  githubSourceFromUri,
  METHOD_LABELS,
  type VerifyAttestationItem,
  type VerifySignaturePayload,
} from './attestation-rows.ts';

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const SHA = 'f'.repeat(64);
const IMAGE = `docker.io/stellar/stellar-cli@sha256:${'e'.repeat(64)}`;

const item = (overrides: Partial<VerifyAttestationItem> = {}): VerifyAttestationItem => ({
  verifier: {
    address: 'GVERIFIERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    handle: 'signet-verifier',
  },
  signed: true,
  method: 'Sep58Rebuild',
  result: 'Verified',
  reason: null,
  sourceUri: `https://codeload.github.com/o/r/tar.gz/${COMMIT}`,
  sourceSha256: SHA,
  buildImage: IMAGE,
  ledger: 100,
  tx: 'a'.repeat(64),
  ...overrides,
});

const payload = (
  attestations: VerifyAttestationItem[],
  network = 'testnet',
): VerifySignaturePayload => ({ registry: { contractId: 'CREGISTRY', network }, attestations });

test('every method is named in words', () => {
  assert.deepEqual(METHOD_LABELS, {
    Sep58Rebuild: 'Rebuilt from source (SEP-58)',
    Sep55Attestation: 'GitHub build attestation (SEP-55)',
    OutOfBand: 'Source submitted separately',
    UpgradeCheck: 'Upgrade check',
  });
  const [row] = buildSignatureRows(
    payload([item({ method: 'Sep55Attestation', result: 'Mismatch' })]),
  );
  assert.equal(row?.method, 'GitHub build attestation (SEP-55)');
  assert.equal(row?.result, 'GitHub build signature does not match');
});

test('one row per signed attestation: a verifier that signed two methods has two rows', () => {
  const rows = buildSignatureRows(
    payload([
      item({ method: 'Sep55Attestation', tx: 'b'.repeat(64) }),
      item({ method: 'Sep58Rebuild' }),
      item({ signed: false, method: 'Sep58Rebuild', tx: 'c'.repeat(64) }),
    ]),
  );
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((row) => row.verifier.handle),
    ['signet-verifier', 'signet-verifier'],
  );
});

test('rows go strongest method first, then newest ledger first', () => {
  const rows = buildSignatureRows(
    payload([
      item({ method: 'UpgradeCheck', result: 'Passed', ledger: 900, tx: '1' }),
      item({ method: 'OutOfBand', ledger: 800, tx: '2' }),
      item({ method: 'Sep55Attestation', ledger: 700, tx: '3' }),
      item({ method: 'Sep58Rebuild', ledger: 100, tx: '4' }),
      item({ method: 'Sep58Rebuild', ledger: 200, tx: '5' }),
    ]),
  );
  assert.deepEqual(
    rows.map((row) => row.tx?.hash),
    ['5', '4', '3', '2', '1'],
  );
});

test('a github: URI links the repo only', () => {
  const [row] = buildSignatureRows(payload([item({ sourceUri: 'github:o/r' })]));
  assert.deepEqual(row?.source, {
    kind: 'github',
    repo: 'o/r',
    repoUrl: 'https://github.com/o/r',
    commit: null,
    commitUrl: null,
  });
});

test('a github: URI that pins a commit links the repo and the commit', () => {
  const [row] = buildSignatureRows(payload([item({ sourceUri: `github:o/r@${COMMIT}` })]));
  assert.deepEqual(row?.source, {
    kind: 'github',
    repo: 'o/r',
    repoUrl: 'https://github.com/o/r',
    commit: { display: '0123456', full: COMMIT },
    commitUrl: `https://github.com/o/r/commit/${COMMIT}`,
  });
});

test('a SEP-55 result never claims the code was rebuilt', () => {
  for (const result of ['Verified', 'Mismatch']) {
    const [row] = buildSignatureRows(payload([item({ method: 'Sep55Attestation', result })]));
    assert.match(row!.result, /^GitHub build signature/);
    assert.doesNotMatch(row!.result, /rebuilt/i);
  }
});

test('a codeload URL links the repo and its commit', () => {
  const [row] = buildSignatureRows(payload([item()]));
  assert.deepEqual(row?.source, {
    kind: 'github',
    repo: 'o/r',
    repoUrl: 'https://github.com/o/r',
    commit: { display: '0123456', full: COMMIT },
    commitUrl: `https://github.com/o/r/commit/${COMMIT}`,
  });
});

test('any other source is text, never a link, and an empty one shows nothing', () => {
  const [gitlab] = buildSignatureRows(payload([item({ sourceUri: 'https://gitlab.com/o/r' })]));
  assert.deepEqual(gitlab?.source, { kind: 'text', text: 'https://gitlab.com/o/r' });
  const [empty] = buildSignatureRows(payload([item({ sourceUri: '' })]));
  assert.equal(empty?.source, null);
  for (const uri of [
    'github:o/r/extra',
    'github:-o/r',
    'github:o/..',
    'github:o/r@main',
    `https://codeload.github.com/o/r/tar.gz/${COMMIT}?x=1`,
    `https://codeload.github.com.evil.example/o/r/tar.gz/${COMMIT}`,
    `http://codeload.github.com/o/r/tar.gz/${COMMIT}`,
    `javascript:https://codeload.github.com/o/r/tar.gz/${COMMIT}`,
    'https://codeload.github.com/o/r/tar.gz/main',
  ]) {
    assert.equal(githubSourceFromUri(uri), null, uri);
  }
});

test('the source hash and build image are truncated, with the full value kept for the title', () => {
  const [row] = buildSignatureRows(payload([item()]));
  assert.equal(row?.sourceSha256?.full, SHA);
  assert.ok((row?.sourceSha256?.display.length ?? 0) < SHA.length);
  assert.equal(row?.buildImage?.full, IMAGE);
  assert.ok((row?.buildImage?.display.length ?? 0) < IMAGE.length);
  const [bare] = buildSignatureRows(payload([item({ sourceSha256: null, buildImage: null })]));
  assert.equal(bare?.sourceSha256, null);
  assert.equal(bare?.buildImage, null);
});

test('rows say the ledger, link the verifier profile and carry the reason text', () => {
  const [row] = buildSignatureRows(
    payload([
      item({
        result: 'Unreproducible',
        reason: {
          code: 201,
          slug: 'no_sep58_meta',
          text: 'The wasm carries no SEP-58 build metadata.',
        },
        ledger: 51234,
      }),
    ]),
  );
  assert.equal(row?.signedAt, 'Signed at ledger 51234');
  assert.equal(row?.verifier.profileHref, '/p/signet-verifier');
  assert.equal(row?.result, 'Could not be reproduced');
  assert.equal(row?.reason, 'The wasm carries no SEP-58 build metadata.');
});

test('the signing transaction links to the registry network, not the configured one', () => {
  const tx = 'd'.repeat(64);
  const rows = buildSignatureRows(
    payload([item({ tx }), item({ method: 'Sep55Attestation', tx: 'e'.repeat(64) })], 'mainnet'),
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.tx?.url, `https://stellar.expert/explorer/public/tx/${tx}`);
  for (const row of rows) {
    assert.match(
      row.tx?.url ?? '',
      /^https:\/\/stellar\.expert\/explorer\/public\/tx\/[0-9a-f]{64}$/,
    );
  }
  const [testnet] = buildSignatureRows(payload([item({ tx })], 'testnet'));
  assert.equal(testnet?.tx?.url, `https://stellar.expert/explorer/testnet/tx/${tx}`);
});

test('without a known registry there is no transaction link', () => {
  const [row] = buildSignatureRows({ registry: null, attestations: [item()] });
  assert.equal(row?.tx?.url, null);
});

test('a signature whose transaction is no longer known still gets a row', () => {
  const [row] = buildSignatureRows(payload([item({ tx: null, ledger: null })]));
  assert.equal(row?.tx, null);
  assert.equal(row?.signedAt, 'Signed on chain');
});
