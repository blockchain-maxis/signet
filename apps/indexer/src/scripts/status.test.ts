import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  collectStatus,
  formatStatusReport,
  type CursorRow,
  type HeartbeatRow,
  type RpcHealthInfo,
  type StatusStore,
} from './status.ts';

const NOW = Date.parse('2026-12-22T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms);

function fakeStore(opts: {
  heartbeats: HeartbeatRow[];
  cursors: CursorRow[];
  walletsWaitingScan?: number;
  overdueWasmChecks?: number;
}): StatusStore {
  return {
    indexerHeartbeat: {
      findMany: async () => opts.heartbeats,
    },
    indexerCursor: {
      findMany: async () => opts.cursors,
    },
    wallet: {
      count: async () => opts.walletsWaitingScan ?? 0,
    },
    contract: {
      count: async () => opts.overdueWasmChecks ?? 0,
    },
  };
}

function fakeRpc(info: RpcHealthInfo) {
  return {
    getHealth: async () => info,
  };
}

test('exit 0 when tick is fresh, workers healthy, and event cursor inside retention', async () => {
  const report = await collectStatus({
    now: () => NOW,
    staleAfterMs: 600_000,
    store: fakeStore({
      heartbeats: [
        { worker: 'tick', lastSuccessAt: ago(30_000), lastFailureAt: null, lastError: null },
        {
          worker: 'attestation',
          lastSuccessAt: ago(30_000),
          lastFailureAt: ago(120_000),
          lastError: 'transient rpc timeout',
        },
      ],
      cursors: [
        { id: 'main', lastLedger: 10_000, updatedAt: ago(30_000) },
        { id: 'attestation', lastLedger: 9_950, updatedAt: ago(30_000) },
      ],
      walletsWaitingScan: 2,
      overdueWasmChecks: 3,
    }),
    rpc: fakeRpc({ latestLedger: 10_000, oldestLedger: 2_000, source: 'getHealth' }),
  });

  assert.equal(report.exitCode, 0);
  assert.equal(report.status, 'healthy');
  assert.equal(report.rpc.oldestLedgerSource, 'rpc');
  assert.equal(report.queues.walletsWaitingScan, 2);
  assert.equal(report.queues.overdueWasmChecks, 3);

  // Ensure JSON output round-trips and lists every worker.
  const parsed = JSON.parse(JSON.stringify(report));
  assert.deepEqual(
    parsed.workers.map((w: { worker: string }) => w.worker),
    ['attestation', 'tick'],
  );
  assert.equal(parsed.cursors.find((c: { id: string }) => c.id === 'attestation').lagLedgers, 50);
  assert.equal(parsed.cursors.find((c: { id: string }) => c.id === 'attestation').inRetention, true);
});

test('exit 1 when tick is stale beyond INDEXER_STALE_AFTER_MS', async () => {
  const report = await collectStatus({
    now: () => NOW,
    staleAfterMs: 600_000,
    store: fakeStore({
      heartbeats: [
        { worker: 'tick', lastSuccessAt: ago(601_000), lastFailureAt: null, lastError: null },
      ],
      cursors: [{ id: 'attestation', lastLedger: 9_990, updatedAt: ago(601_000) }],
    }),
    rpc: fakeRpc({ latestLedger: 10_000, oldestLedger: 2_000, source: 'getHealth' }),
  });

  assert.equal(report.exitCode, 1);
  assert.equal(report.status, 'stale');
  const tick = report.workers.find((w) => w.worker === 'tick');
  assert.equal(tick?.stale, true);
});

test('exit 2 when a worker lastFailureAt is newer than lastSuccessAt', async () => {
  const report = await collectStatus({
    now: () => NOW,
    staleAfterMs: 600_000,
    store: fakeStore({
      heartbeats: [
        { worker: 'tick', lastSuccessAt: ago(30_000), lastFailureAt: null, lastError: null },
        {
          worker: 'deployment',
          lastSuccessAt: ago(300_000),
          lastFailureAt: ago(30_000),
          lastError: 'Horizon 429',
        },
      ],
      cursors: [{ id: 'attestation', lastLedger: 9_990, updatedAt: ago(30_000) }],
    }),
    rpc: fakeRpc({ latestLedger: 10_000, oldestLedger: 2_000, source: 'getHealth' }),
  });

  assert.equal(report.exitCode, 2);
  assert.equal(report.status, 'failing');
  const dep = report.workers.find((w) => w.worker === 'deployment');
  assert.equal(dep?.failing, true);
  assert.equal(dep?.lastError, 'Horizon 429');

  const text = formatStatusReport(report);
  assert.match(text, /deployment \[failing\]/);
  assert.match(text, /Horizon 429/);
});

test('exit 3 when an event cursor is outside RPC retention (using configured window fallback)', async () => {
  const report = await collectStatus({
    now: () => NOW,
    staleAfterMs: 600_000,
    eventWindowLedgers: 8_000,
    store: fakeStore({
      heartbeats: [
        { worker: 'tick', lastSuccessAt: ago(30_000), lastFailureAt: null, lastError: null },
      ],
      cursors: [
        { id: 'main', lastLedger: 100, updatedAt: ago(30_000) },
        { id: 'attestation', lastLedger: 1_500, updatedAt: ago(30_000) },
      ],
    }),
    rpc: fakeRpc({ latestLedger: 10_000, oldestLedger: null, source: 'getLatestLedger' }),
  });

  assert.equal(report.exitCode, 3);
  assert.equal(report.status, 'cursor_out_of_retention');
  assert.equal(report.rpc.oldestLedger, 2_000);
  assert.equal(report.rpc.oldestLedgerSource, 'configured_window');

  const main = report.cursors.find((c) => c.id === 'main');
  assert.equal(main?.isEventCursor, false);
  assert.equal(main?.outsideRetention, false);

  const att = report.cursors.find((c) => c.id === 'attestation');
  assert.equal(att?.isEventCursor, true);
  assert.equal(att?.outsideRetention, true);
  assert.equal(att?.lagLedgers, 8_500);

  const text = formatStatusReport(report);
  assert.match(text, /OUTSIDE RETENTION/);
});

test('groups workers and cursors by instance suffix when present (#1230)', async () => {
  const report = await collectStatus({
    now: () => NOW,
    staleAfterMs: 600_000,
    store: fakeStore({
      heartbeats: [
        { worker: 'tick:testnet', lastSuccessAt: ago(10_000), lastFailureAt: null, lastError: null },
        { worker: 'tick:mainnet', lastSuccessAt: ago(10_000), lastFailureAt: null, lastError: null },
      ],
      cursors: [
        { id: 'attestation:testnet', lastLedger: 9_990, updatedAt: ago(10_000) },
        { id: 'attestation:mainnet', lastLedger: 9_980, updatedAt: ago(10_000) },
      ],
    }),
    rpc: fakeRpc({ latestLedger: 10_000, oldestLedger: 2_000, source: 'getHealth' }),
  });

  assert.equal(report.exitCode, 0);
  assert.deepEqual(
    report.instances.map((i) => i.instance),
    ['mainnet', 'testnet'],
  );
  const text = formatStatusReport(report);
  assert.match(text, /=== Instance: mainnet ===/);
  assert.match(text, /=== Instance: testnet ===/);
});
