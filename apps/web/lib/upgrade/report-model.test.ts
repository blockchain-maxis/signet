import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HASH_MISMATCH_MESSAGE,
  V1_NO_REPORT_MESSAGE,
  canonicalJson,
  computeBundleHash,
  isValidBundleHash,
  verifyBundleForPage,
} from './report-model.ts';

test('isValidBundleHash accepts only lowercase 64-hex hashes', () => {
  assert.equal(isValidBundleHash('a'.repeat(64)), true);
  assert.equal(isValidBundleHash('A'.repeat(64)), false);
  assert.equal(isValidBundleHash('xyz'), false);
});

test('canonicalJson sorts keys and omits bundleHash', () => {
  const out = canonicalJson({ z: 1, bundleHash: 'ignored', a: { d: 2, c: 3 } });
  assert.equal(out, '{"a":{"c":3,"d":2},"z":1}');
});

test('v1 bundle returns the rerun message', () => {
  const res = verifyBundleForPage('a'.repeat(64), JSON.stringify({ version: 1 }));
  assert.equal(res.status, 'v1_no_report');
  assert.equal(res.message, V1_NO_REPORT_MESSAGE);
});

test('v2 bundle verifies against its canonical sha256 hash and fails if tampered', () => {
  const bundle = { version: 2, network: 'testnet', ledger: 100, report: { failed: 7, total: 50 } };
  const hash = computeBundleHash(bundle);
  const raw = JSON.stringify({ ...bundle, bundleHash: hash });

  const ok = verifyBundleForPage(hash, raw);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.computedHash, hash);

  const tampered = verifyBundleForPage(
    hash,
    JSON.stringify({ ...bundle, ledger: 101, bundleHash: hash }),
  );
  assert.equal(tampered.status, 'hash_mismatch');
  assert.equal(tampered.message, HASH_MISMATCH_MESSAGE);
});
