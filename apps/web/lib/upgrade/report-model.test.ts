import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import {
  HASH_MISMATCH_MESSAGE,
  V1_NO_REPORT_MESSAGE,
  buildUpgradeReportView,
  isValidBundleHash,
  summariseReport,
  verifyBundleForPage,
} from './report-model.ts';
import { bundleHash } from './canonical-bundle.mjs';

const FIXTURE_HASH = 'd82c50c30f2d31433972dcc3969021fa30df34ac6572fbbf48e5c069d35e36e7';
const FIXTURE_URL = new URL(
  `../../e2e/fixtures/upgrade/${FIXTURE_HASH}.json`,
  import.meta.url,
);
const VECTORS_DIR = new URL('../../../../sandbox/protocol/testdata/bundle-hash/', import.meta.url);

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

test('committed v2 fixture passes integrity check, maps to page view, and fails if one byte changes', () => {
  const raw = readFileSync(FIXTURE_URL, 'utf8');
  const check = verifyBundleForPage(FIXTURE_HASH, raw);
  assert.equal(check.status, 'ok');
  assert.equal(check.computedHash, FIXTURE_HASH);

  const view = buildUpgradeReportView(check.bundle!);
  assert.ok(view);
  assert.equal(view.network, 'testnet');
  assert.equal(view.ledger, 1200);
  assert.equal(view.replays.length, 2);
  assert.equal(view.replays[0]!.fidelityLabel, 'saved call');
  assert.equal(view.replays[1]!.fidelityLabel, 'low fidelity');
  assert.ok(view.replays[1]!.txUrl?.includes('stellar.expert/explorer/testnet/tx/'));
  assert.equal(view.changesByFunction.length, 1);
  assert.deepEqual(view.changesByFunction[0]!.classes, ['cost']);

  // Changing a single byte breaks integrity.
  const tampered = raw.replace('"ledger": 1200', '"ledger": 1201');
  const bad = verifyBundleForPage(FIXTURE_HASH, tampered);
  assert.equal(bad.status, 'hash_mismatch');
  assert.equal(bad.message, HASH_MISMATCH_MESSAGE);
});

test('every v2 vector in sandbox/protocol/testdata/bundle-hash/ hashes as listed', () => {
  const names = readdirSync(VECTORS_DIR).filter((n) => n.startsWith('v2-'));
  assert.ok(names.length > 0);
  for (const name of names) {
    const raw = readFileSync(new URL(name, VECTORS_DIR), 'utf8');
    const parsed = JSON.parse(raw) as { bundleHash: string };
    assert.equal(bundleHash(raw), parsed.bundleHash, name);
  }
});

test('the headline and changesByFunction group breaking, behavioural, and cost findings', () => {
  const replay = (group: string, cls?: string) => ({
    name: `tx-${group || 'ok'}`,
    function: 'transfer',
    group,
    source: 'real',
    failed: group === 'breaking',
    differences: cls ? [{ class: cls, text: `${cls} diff` }] : [],
    fidelity: { high: true },
  });
  const bundle = {
    fork: { contract: `C${'A'.repeat(55)}`, ledger: 12 },
    network: { name: 'mainnet' },
    report: {
      result: 'failed',
      replays: [replay('breaking', 'breaking'), replay('', undefined), replay('ignored')],
      spec: [],
      layout: [],
    },
  };
  const summary = summariseReport(bundle);
  assert.equal(summary?.headline, '1 of 2 real calls would now break');
  assert.deepEqual(summary?.counts, { breaking: 1, behavioural: 0, cost: 0 });
  assert.equal(summary?.network, 'mainnet');

  const view = buildUpgradeReportView(bundle);
  assert.ok(view);
  assert.equal(view.changesByFunction[0]!.functionName, 'transfer');
  assert.deepEqual(view.changesByFunction[0]!.classes, ['breaking']);
  assert.equal(summariseReport({ version: 2 }), null);
});
