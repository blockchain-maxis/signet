import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { healthServer } from './http';

test('reports liveness, failed readiness checks and metrics', async () => {
  let tick = 0;
  const server = healthServer({
    lastTickAt: () => tick,
    now: () => 200_000,
    checks: {
      rpc: async () => true,
      engine: async () => {
        throw new Error('down');
      },
      slow: () => new Promise<boolean>(() => {}),
    },
    checkTimeoutMs: 10,
    metrics: () => ({ verifier_queue_depth: 2 }),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${base}/healthz`)).status, 503);
    tick = 150_000;
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    const ready = await fetch(`${base}/readyz`);
    assert.equal(ready.status, 503);
    assert.deepEqual(((await ready.json()) as { failed: string[] }).failed, ['engine', 'slow']);
    assert.match(await (await fetch(`${base}/metrics`)).text(), /verifier_queue_depth 2/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
