import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PostgresJobStore,
  type VerificationJobPrismaClient,
  type VerificationJobRow,
} from './postgres.ts';
import { runIndexerFeed } from '../feeds/indexer.ts';

test('enqueue twice uses the same dedupeKey and fail reschedules', async () => {
  const rows = new Map<string, VerificationJobRow>();
  const prisma: VerificationJobPrismaClient = {
    verificationJob: {
      upsert: async ({ where, create }) => {
        const existing = rows.get(where.dedupeKey);
        if (existing) return existing;
        const row: VerificationJobRow = {
          id: `job-${rows.size + 1}`,
          dedupeKey: String(create.dedupeKey),
          wasmHash: String(create.wasmHash),
          contractId: (create.contractId as string | null) ?? null,
          network: String(create.network),
          kind: String(create.kind),
          submission: create.submission ?? null,
          state: 'queued',
          attempts: 0,
          nextRunAt: create.nextRunAt as Date,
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
    },
    $queryRaw: async () => [] as never,
  };

  const store = new PostgresJobStore(prisma);
  await store.enqueue({
    dedupeKey: 'k1',
    wasmHash: 'AA'.repeat(32),
    network: 'testnet',
    kind: 'verify',
  });
  await store.enqueue({
    dedupeKey: 'k1',
    wasmHash: 'AA'.repeat(32),
    network: 'testnet',
    kind: 'verify',
  });
  assert.equal(rows.size, 1);

  const retryAt = new Date('2026-12-23T00:00:00Z');
  const failed = await store.fail('job-1', 'timeout', retryAt);
  assert.equal(failed.state, 'queued');
  assert.equal(failed.lastError, 'timeout');
  assert.deepEqual(failed.nextRunAt, retryAt);
});

test('runIndexerFeed enqueues each distinct wasm hash once', async () => {
  const queued: string[] = [];
  const res = await runIndexerFeed({
    db: {
      contract: {
        findMany: async () => [
          { wasmHash: 'aa'.repeat(32), network: 'testnet', address: 'C1' },
          { wasmHash: 'AA'.repeat(32), network: 'testnet', address: 'C2' },
          { wasmHash: 'bb'.repeat(32), network: 'testnet', address: 'C3' },
        ],
      },
    },
    enqueue: async (job) => {
      queued.push(job.dedupeKey);
    },
  });
  assert.equal(res.enqueued, 2);
  assert.equal(queued.length, 2);
});
