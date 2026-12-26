import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureLogs } from './capture-logs.ts';
import { IndexerMetrics, refreshCursorLag, startMetricsServer } from './metrics.ts';
import { runTick, type TickWorkers } from './tick.ts';

/** A clock the test moves by hand. */
function clock(startMs = 1_760_000_000_000) {
  let t = startMs;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

/** Workers that each return a small fixed count; `operations` can be made to throw. */
function workers(metrics: IndexerMetrics, failOperations: boolean): TickWorkers {
  return {
    attestation: async () => ({ eventsDecoded: 2 }),
    verification: async () => ({ verificationEventsDecoded: 1 }),
    deployment: async () => ({
      highestLedger: 5_000,
      walletsScanned: 3,
      contractsFound: 1,
      walletsStopped: 0,
    }),
    activity: async () => ({ snapshotsWritten: 4 }),
    operations: async () => {
      if (failOperations) throw new Error('horizon is down');
      return { opsUpserted: 7 };
    },
    executableRefresh: async () => ({ wasmChanged: 0 }),
    saveCursor: async () => {},
    metrics,
  };
}

/** The sample lines of a rendering, without HELP and TYPE. */
const samples = (text: string) => text.split('\n').filter((l) => l && !l.startsWith('#'));

test('after two ticks with one failing worker, /metrics has the expected lines and labels', async () => {
  const c = clock();
  const metrics = new IndexerMetrics(c.now);
  await captureLogs(() => runTick(workers(metrics, false)));
  c.advance(30_000);
  await captureLogs(() => runTick(workers(metrics, true)));
  metrics.setCursorLag('main', 12);

  const lines = samples(metrics.render());
  const has = (line: string) =>
    assert.ok(lines.includes(line), `missing: ${line}\n${lines.join('\n')}`);
  has('signet_indexer_ticks_total 2');
  // Totals add up over both ticks; the failed operations call counts as zero.
  has('signet_indexer_events_decoded_total 4');
  has('signet_indexer_wallets_scanned_total 6');
  has('signet_indexer_ops_upserted_total 7');
  has('signet_indexer_snapshots_written_total 8');
  has('signet_indexer_gaps_pruned_total 0');
  // One failure, for operations only; every worker that ran is listed, at 0 if it never failed.
  has('signet_indexer_worker_failures_total{worker="operations"} 1');
  has('signet_indexer_worker_failures_total{worker="attestation"} 0');
  has('signet_indexer_worker_failures_total{worker="cursor"} 0');
  // The last success of operations is the first tick; the others succeeded in the second.
  has('signet_indexer_worker_last_success_timestamp_seconds{worker="operations"} 1760000000');
  has('signet_indexer_worker_last_success_timestamp_seconds{worker="attestation"} 1760000030');
  has('signet_indexer_last_tick_timestamp_seconds 1760000030');
  has('signet_indexer_cursor_lag_ledgers{cursor="main"} 12');
  assert.ok(lines.some((l) => /^signet_indexer_tick_duration_seconds \d+(\.\d+)?$/.test(l)));
  // Workers not run (invocations, prune) are not invented.
  assert.ok(!lines.some((l) => l.includes('worker="invocations"') || l.includes('worker="prune"')));
});

test('every metric name is a valid Prometheus name, with HELP and TYPE once each', async () => {
  const metrics = new IndexerMetrics();
  await captureLogs(() => runTick(workers(metrics, true)));
  metrics.setCursorLag('attestation', 3);
  const text = metrics.render();

  const names = new Set(samples(text).map((l) => l.split(/[{ ]/)[0] as string));
  assert.ok(names.size >= 20, `only ${names.size} metrics`);
  for (const name of names) {
    assert.match(name, /^[a-z_:][a-z0-9_:]*$/);
    assert.ok(name.startsWith('signet_indexer_'), name);
    assert.equal(
      text.split('\n').filter((l) => l.startsWith(`# TYPE ${name} `)).length,
      1,
      `TYPE of ${name}`,
    );
    assert.equal(
      text.split('\n').filter((l) => l.startsWith(`# HELP ${name} `)).length,
      1,
      `HELP of ${name}`,
    );
  }
  for (const name of names) {
    const type = text.match(new RegExp(`^# TYPE ${name} (\\w+)$`, 'm'))?.[1];
    if (name.endsWith('_total')) assert.equal(type, 'counter', name);
    else assert.equal(type, 'gauge', name);
  }
  assert.ok(text.endsWith('\n'));
});

test('before any tick, only the zero counters are shown', () => {
  const lines = samples(new IndexerMetrics().render());
  assert.ok(lines.includes('signet_indexer_ticks_total 0'));
  assert.ok(!lines.some((l) => l.startsWith('signet_indexer_tick_duration_seconds')));
  assert.ok(!lines.some((l) => l.startsWith('signet_indexer_last_tick_timestamp_seconds')));
  assert.ok(!lines.some((l) => l.includes('{')), 'no labelled series before a worker ran');
});

test('label values are escaped', () => {
  const metrics = new IndexerMetrics();
  metrics.setCursorLag('a"b\\c\nd', 1);
  assert.ok(
    metrics.render().includes('signet_indexer_cursor_lag_ledgers{cursor="a\\"b\\\\c\\nd"} 1'),
  );
});

test('refreshCursorLag sets the lag of every cursor, never below zero', async () => {
  const metrics = new IndexerMetrics();
  await refreshCursorLag(metrics, {
    latestLedger: async () => 10_000,
    cursors: async () => [
      { id: 'main', lastLedger: 9_990 },
      { id: 'attestation', lastLedger: 10_004 },
    ],
  });
  const lines = samples(metrics.render());
  assert.ok(lines.includes('signet_indexer_cursor_lag_ledgers{cursor="main"} 10'));
  assert.ok(lines.includes('signet_indexer_cursor_lag_ledgers{cursor="attestation"} 0'));
});

test('a failed lag read is logged and keeps the previous values', async () => {
  const metrics = new IndexerMetrics();
  metrics.setCursorLag('main', 7);
  const { lines } = await captureLogs(() =>
    refreshCursorLag(metrics, {
      latestLedger: async () => {
        throw new Error('rpc down');
      },
      cursors: async () => [{ id: 'main', lastLedger: 1 }],
    }),
  );
  assert.deepEqual(
    lines.map((l) => [l.level, l.message]),
    [['warn', 'metrics.cursorLagFailed']],
  );
  assert.ok(metrics.render().includes('signet_indexer_cursor_lag_ledgers{cursor="main"} 7'));
});

test('with port 0, /healthz is 503 before the first tick and 200 after it', async () => {
  const c = clock();
  const metrics = new IndexerMetrics(c.now);
  const { result: server } = await captureLogs(() =>
    startMetricsServer({
      metrics,
      port: 0,
      host: '127.0.0.1',
      livenessMaxAgeMs: 120_000,
      now: c.now,
    }),
  );
  try {
    assert.ok(server.port > 0, 'a random port was bound');
    const get = (path: string) => fetch(`http://127.0.0.1:${server.port}${path}`);

    const before = await get('/healthz');
    assert.equal(before.status, 503);
    assert.deepEqual(await before.json(), { ok: false, lastTickAgeMs: null, maxAgeMs: 120_000 });

    await captureLogs(() => runTick(workers(metrics, false)));
    const after = await get('/healthz');
    assert.equal(after.status, 200);
    assert.equal((await after.json()).ok, true);

    // A tick that finished longer ago than the limit is stale again.
    c.advance(120_001);
    assert.equal((await get('/healthz')).status, 503);

    const m = await get('/metrics');
    assert.equal(m.status, 200);
    assert.equal(m.headers.get('content-type'), 'text/plain; version=0.0.4; charset=utf-8');
    assert.match(await m.text(), /^signet_indexer_ticks_total 1$/m);

    assert.equal((await get('/nope')).status, 404);
    assert.equal(
      (await fetch(`http://127.0.0.1:${server.port}/metrics`, { method: 'POST' })).status,
      405,
    );
  } finally {
    await server.close();
  }
});
