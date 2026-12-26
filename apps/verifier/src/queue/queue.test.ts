import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StopWorkerError, TerminalJobError } from './errors';
import { memoryJobStore } from './memory';
import { drain, retryAt } from './worker';

const job = { wasmHash: 'aa', network: 'testnet', kind: 'auto' } as const;

test('keeps one auto job per wasm hash', async () => {
  const store = memoryJobStore();
  await store.enqueue(job, 0);
  await store.enqueue({ ...job, contractId: 'C2' }, 0);
  assert.equal((await store.stats()).queued, 1);
});

test('backs off and gives up', () => {
  assert.equal(retryAt(1, 0), 60_000);
  assert.equal(retryAt(3, 0), 240_000);
  assert.equal(retryAt(5, 0), null);
});

test('never runs more jobs at once than allowed, and requeues failures', async () => {
  const store = memoryJobStore();
  for (const wasmHash of ['a', 'b', 'c', 'd']) await store.enqueue({ ...job, wasmHash }, 0);
  let active = 0;
  let peak = 0;
  await drain(
    store,
    async (j) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      if (j.wasmHash === 'd') throw new Error('boom');
    },
    { concurrency: 2, now: () => 0 },
  );
  assert.equal(peak, 2);
  assert.deepEqual(await store.stats(), { queued: 1, running: 0, done: 3, failed: 0 });
});

test('gives up on a terminal error at once', async () => {
  const store = memoryJobStore();
  await store.enqueue(job, 0);
  await drain(store, async () => Promise.reject(new TerminalJobError('full')), { now: () => 0 });
  assert.deepEqual(await store.stats(), { queued: 0, running: 0, done: 0, failed: 1 });
});

test('a stop error ends the drain and loses no job', async () => {
  const store = memoryJobStore();
  for (const wasmHash of ['a', 'b', 'c']) await store.enqueue({ ...job, wasmHash }, 0);
  const ran: string[] = [];
  const stop = new StopWorkerError('suspended');
  const run = async (j: { wasmHash: string }) => {
    ran.push(j.wasmHash);
    throw stop;
  };
  await assert.rejects(drain(store, run, { now: () => 0 }), stop);
  assert.equal(ran.length, 1);
  assert.deepEqual(await store.stats(), { queued: 3, running: 0, done: 0, failed: 0 });
});
