import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HASH_MISMATCH_MESSAGE,
  V1_NO_REPORT_MESSAGE,
  summariseReport,
  isValidBundleHash,
  verifyBundleForPage,
} from './report-model.ts';
import { bundleHash } from './canonical-bundle.mjs';

test('isValidBundleHash accepts only lowercase 64-hex hashes', () => {
  assert.equal(isValidBundleHash('a'.repeat(64)), true);
  assert.equal(isValidBundleHash('A'.repeat(64)), false);
  assert.equal(isValidBundleHash('xyz'), false);
});

test('v1 bundle returns the rerun message', () => {
  const res = verifyBundleForPage('a'.repeat(64), JSON.stringify({ version: 1 }));
  assert.equal(res.status, 'v1_no_report');
  assert.equal(res.message, V1_NO_REPORT_MESSAGE);
});

test('v2 bundle verifies against its canonical sha256 hash and fails if tampered', () => {
  const bundle = { version: 2, network: 'testnet', ledger: 100, report: { failed: 7, total: 50 } };
  const hash = bundleHash(JSON.stringify(bundle));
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

test('the headline comes from the report', () => {
  const replay = (group: string) => ({ group, source: 'real' });
  const summary = summariseReport({
    fork: { contract: `C${'A'.repeat(55)}`, ledger: 12 },
    network: { name: 'testnet' },
    report: { result: 'failed', replays: [replay('breaking'), replay(''), replay('ignored')] },
  });
  assert.equal(summary?.headline, '1 of 2 real calls would now break');
  assert.deepEqual(summary?.counts, { breaking: 1, behavioural: 0, cost: 0 });
  assert.equal(summary?.network, 'testnet');
  assert.equal(summariseReport({ version: 2 }), null);
});
