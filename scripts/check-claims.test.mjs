import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readClaims, offlineCheck, checkContract, checkTx, checkUrl, checkHealth, checkNpm, checkRelease } from './check-claims.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function FakeRes(status, jsonBody) {
  let bodyResolved = false;
  const body = jsonBody ?? {};
  return {
    status,
    ok: status === 200,
    json: () => {
      bodyResolved = true;
      return body;
    },
    text: () => JSON.stringify(body),
  };
}

test('offline check passes on real repo docs', () => {
  const claims = readClaims();
  const errors = offlineCheck({ root: ROOT, claims });
  assert.strictEqual(errors.length, 0, JSON.stringify(errors));
});

test('offline check fails on an uncovered contract id in a temp README', async () => {
  const fs = await import('node:fs/promises');
  const tmp = path.join(ROOT, 'docs', 'tmp-offline-test.md');
  // Write a README with a contract id that is NOT in the claims manifest.
  // C + 55 B's is a valid contract id pattern but not in claims.
  await fs.writeFile(tmp, 'C' + 'B'.repeat(55) + '\n', 'utf8');
  try {
    const claims = readClaims();
    const errors = offlineCheck({ root: ROOT, docs: ['docs/tmp-offline-test.md'], claims });
    assert.ok(errors.length > 0, 'expected offline check to fail');
    assert.ok(errors.some((e) => e.includes('not covered')), JSON.stringify(errors));
  } finally {
    await fs.rm(tmp, { force: true });
  }
});

test('offline check fails on an entry whose text is gone', async () => {
  const claims = readClaims();
  const badClaims = [{ ...claims[0], text: 'this text definitely does not exist anywhere' }];
  const errors = offlineCheck({ root: ROOT, docs: ['README.md'], claims: badClaims });
  assert.ok(errors.length > 0, 'expected offline check to fail');
  assert.ok(errors.some((e) => e.includes('text')), JSON.stringify(errors));
});

test('offline check allows example ids from allowlist', async () => {
  const fs = await import('node:fs/promises');
  const tmp = path.join(ROOT, 'docs', 'tmp-offline-allowlist.md');
  await fs.writeFile(tmp, '# Doc\nCDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC\n', 'utf8');
  try {
    const claims = readClaims();
    const errors = offlineCheck({ root: ROOT, docs: ['docs/tmp-offline-allowlist.md'], claims });
    assert.strictEqual(errors.length, 0, JSON.stringify(errors));
  } finally {
    await fs.rm(tmp, { force: true });
  }
});

test('url kind passes with expected status and fails otherwise', async () => {
  const claims = readClaims();
  const urlClaim = claims.find((c) => c.kind === 'url');

  let calls = 0;
  const passFetch = async (url) => {
    calls += 1;
    assert.strictEqual(url, urlClaim.url);
    return FakeRes(urlClaim.status ?? 200, {});
  };
  const res = await checkUrl(urlClaim, passFetch);
  assert.strictEqual(res.ok, true);

  const wrongFetch = async () => FakeRes(404, {});
  const wrong = await checkUrl(urlClaim, wrongFetch);
  assert.strictEqual(wrong.ok, false);
});

test('npm absent claim fails when registry returns package', async () => {
  const npmClaim = { ...readClaims().find((c) => c.kind === 'npm') };

  const presentFetch = async () => FakeRes(200, { 'dist-tags': { latest: '1.0.0' } });
  const res = await checkNpm(npmClaim, presentFetch);
  assert.strictEqual(res.ok, false);
  assert.ok(res.reason.includes('unexpectedly on npm'));
});

test('npm present claim passes and fails appropriately', async () => {
  const claims = readClaims();
  const npmClaim = { ...claims.find((c) => c.kind === 'npm') };
  const presentClaim = { ...npmClaim, present: true, version: '1.0.0' };

  const passFetch = async () => FakeRes(200, { 'dist-tags': { latest: '1.0.0' } });
  assert.strictEqual((await checkNpm(presentClaim, passFetch)).ok, true);

  const versionFetch = async () => FakeRes(200, { 'dist-tags': { latest: '9.9.9' } });
  assert.strictEqual((await checkNpm(presentClaim, versionFetch)).ok, false);

  const missingFetch = async () => FakeRes(404, {});
  assert.strictEqual((await checkNpm(presentClaim, missingFetch)).ok, false);
});

test('tx kind passes when Horizon says successful and fails otherwise', async () => {
  const claim = { kind: 'tx', hash: 'deadbeef'.repeat(16), network: 'testnet' };
  const passFetch = async (url) => FakeRes(200, { successful: true });
  assert.strictEqual((await checkTx(claim, passFetch)).ok, true);

  const failFetch = async () => FakeRes(200, { successful: false });
  assert.strictEqual((await checkTx(claim, failFetch)).ok, false);
});

test('health kind passes when field matches and fails otherwise', async () => {
  const claim = { kind: 'health', path: '/api/v1/health', field: 'status', value: 'pass', baseUrl: 'https://example.com' };
  const passFetch = async (url) => FakeRes(200, { status: 'pass' });
  assert.strictEqual((await checkHealth(claim, passFetch)).ok, true);

  const failFetch = async () => FakeRes(200, { status: 'down' });
  assert.strictEqual((await checkHealth(claim, failFetch)).ok, false);
});

test('release kind passes when tag exists and fails otherwise', async () => {
  const claim = { kind: 'release', tag: 'v1.0.0', repo: 'blockchain-maxis/signet' };
  const passFetch = async () => FakeRes(200, { name: 'v1.0.0' });
  assert.strictEqual((await checkRelease(claim, passFetch)).ok, true);

  const failFetch = async () => FakeRes(404, { message: 'Not Found' });
  assert.strictEqual((await checkRelease(claim, failFetch)).ok, false);
});

test('release mode fails on TBD placeholders while offline mode ignores them', async () => {
  const fs = await import('node:fs/promises');
  const tmp = path.join(ROOT, 'docs', 'tmp-release-tbd-test.md');
  await fs.writeFile(tmp, '# Quickstart\nValue: TBD (maintainer)\n', 'utf8');
  try {
    const offlineErrors = offlineCheck({
      root: ROOT,
      docs: ['docs/tmp-release-tbd-test.md'],
      claims: [],
      release: false,
    });
    assert.strictEqual(offlineErrors.length, 0);

    const releaseErrors = offlineCheck({
      root: ROOT,
      docs: ['docs/tmp-release-tbd-test.md'],
      claims: [],
      release: true,
    });
    assert.ok(releaseErrors.some((e) => e.includes('TBD')), JSON.stringify(releaseErrors));
  } finally {
    await fs.rm(tmp, { force: true });
  }
});
