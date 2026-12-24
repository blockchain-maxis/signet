import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createJobStore,
  PostgresJobStore,
  type VerificationJobPrismaClient,
  type VerificationJobRow,
} from './postgres.ts';
import { runIndexerFeed } from '../feeds/indexer.ts';
import { memoryJobStore } from './memory.ts';

test('PostgresJobStore implements JobStore: dedupes enqueue, reschedules fail, tracks stats', async () => {
  const rows = new Map<string, VerificationJobRow>();
  const prisma: VerificationJobPrismaClient = {
    verificationJob: {
      upsert: async ({ where, create }) => {
        const existing = rows.get(where.dedupeKey);
        if (existing) return existing;
        const row: VerificationJobRow = {
          id: `job-${rows.size + 1}`,
          dedupeKey: create.dedupeKey,
          wasmHash: create.wasmHash,
          contractId: create.contractId,
          network: create.network,
          kind: create.kind,
          submission: create.submission ?? null,
          state: create.state,
          attempts: create.attempts,
          nextRunAt: create.nextRunAt,
          lastError: null,
          lastTxHash: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        rows.set(where.dedupeKey, row);
        return row;
      },
      update: async ({ where, data }) => {
        const row = [...rows.values()].find((r) => r.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
      findUnique: async ({ where }) => [...rows.values()].find((r) => r.id === where.id) ?? null,
      findMany: async () => [...rows.values()].map((r) => ({ state: r.state })),
    },
    $queryRaw: async () => [] as never,
  };

  const store = new PostgresJobStore(prisma);
  const now = Date.UTC(2026, 11, 22, 0, 0, 0);
  const first = await store.enqueue(
    { wasmHash: 'AA'.repeat(32), network: 'testnet', kind: 'auto' },
    now,
  );
  const second = await store.enqueue(
    { wasmHash: 'aa'.repeat(32), network: 'testnet', kind: 'auto', contractId: 'C2' },
    now + 1000,
  );
  assert.equal(rows.size, 1);
  assert.equal(second.id, first.id);
  assert.deepEqual(await store.stats(), { queued: 1, running: 0, done: 0, failed: 0 });

  const retryAt = now + 60_000;
  await store.fail(first.id, 'timeout', retryAt);
  const rescheduled = await store.get(first.id);
  assert.equal(rescheduled?.state, 'queued');
  assert.equal(rescheduled?.lastError, 'timeout');
  assert.equal(rescheduled?.nextRunAt, retryAt);

  await store.fail(first.id, 'permanent', null);
  assert.equal((await store.get(first.id))?.state, 'failed');
  assert.deepEqual(await store.stats(), { queued: 0, running: 0, done: 0, failed: 1 });
});

test('createJobStore falls back to in-memory store when databaseUrl is null', async () => {
  const managed = createJobStore(null);
  assert.equal(managed.prisma, null);
  const job = await managed.store.enqueue(
    { wasmHash: 'bb'.repeat(32), network: 'testnet', kind: 'auto' },
    100,
  );
  assert.equal((await managed.store.claim(100))?.id, job.id);
  await managed.close();
});

test('runIndexerFeed enqueues each distinct wasm hash once', async () => {
  const store = memoryJobStore();
  const res = await runIndexerFeed({
    db: {
      contract: {
        findMany: async () => [
          { wasmHash: 'aa'.repeat(32), network: 'testnet', address: 'C1' },
          { wasmHash: 'AA'.repeat(32), network: 'testnet', address: 'C2' },
          { wasmHash: 'bb'.repeat(32), network: 'mainnet', address: 'C3' },
        ],
      },
    },
    store,
    now: () => 1_000,
  });
  assert.equal(res.enqueued, 2);
  assert.deepEqual(await store.stats(), { queued: 2, running: 0, done: 0, failed: 0 });
});
