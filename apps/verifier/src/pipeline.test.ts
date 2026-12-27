import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Method, verifyJob } from './pipeline';
import { StopWorkerError } from './queue/errors';

test('signs only the tiers that reached a verdict', async () => {
  const signed: Method[] = [];
  const result = await verifyJob(
    { wasmHash: 'aa', kind: 'auto' },
    {
      resolveWasm: async () => 'wasm',
      tiers: {
        sep58: async () => {
          throw new Error('build failed to start');
        },
        sep55: async () => ({ verdict: 'attested' }),
      },
      sign: async (_, method) => {
        signed.push(method);
      },
    },
  );
  assert.deepEqual(signed, ['sep55']);
  assert.deepEqual(result, { signed: ['sep55'], failed: ['sep58'] });
});

test('skips unknown outcomes and disabled tiers', async () => {
  const result = await verifyJob(
    { wasmHash: 'aa', kind: 'auto' },
    {
      resolveWasm: async () => null,
      tiers: { sep55: async () => ({ verdict: 'unknown' }) },
      sign: async () => assert.fail('must not sign'),
    },
  );
  assert.deepEqual(result, { signed: [], failed: ['sep55'] });
});

test('a verifier that may not sign stops the job instead of failing one method', async () => {
  const stop = new StopWorkerError('suspended');
  const deps = {
    resolveWasm: async () => null,
    tiers: { sep58: async () => ({ verdict: 'verified' }) },
    sign: async () => Promise.reject(stop),
  };
  await assert.rejects(verifyJob({ wasmHash: 'aa', kind: 'auto' }, deps), stop);
});
