import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runPruningWorker, type PruningStore } from './prune.ts';

function createMockPruningStore() {
  const operations: Array<{ id: string; createdAt: Date }> = [];
  const snapshots: Array<{ id: string; capturedAt: Date }> = [];
  const contracts: Array<{ id: string }> = [];
  const invocations: Array<{ id: string; contractId: string; createdAt: Date }> = [];
  const pairings: Array<{ id: string; expiresAt: Date }> = [];
  const gaps: Array<{ id: string; detectedAt: Date }> = [];

  const store: PruningStore = {
    operation: {
      deleteMany: async ({ where }) => {
        const initialCount = operations.length;
        const remaining = operations.filter((op) => !(op.createdAt < where.createdAt.lt));
        const deletedCount = initialCount - remaining.length;
        operations.length = 0;
        operations.push(...remaining);
        return { count: deletedCount };
      },
    },
    contractSnapshot: {
      deleteMany: async ({ where }) => {
        const initialCount = snapshots.length;
        const remaining = snapshots.filter((s) => !(s.capturedAt < where.capturedAt.lt));
        const deletedCount = initialCount - remaining.length;
        snapshots.length = 0;
        snapshots.push(...remaining);
        return { count: deletedCount };
      },
    },
    contract: {
      findMany: async () => contracts,
    },
    pairingState: {
      deleteMany: async ({ where }) => {
        const initialCount = pairings.length;
        const remaining = pairings.filter((p) => !(p.expiresAt < where.expiresAt.lt));
        const deletedCount = initialCount - remaining.length;
        pairings.length = 0;
        pairings.push(...remaining);
        return { count: deletedCount };
      },
    },
    contractInvocation: {
      findMany: async ({ where, skip = 0 }) => {
        const matching = invocations
          .filter((inv) => inv.contractId === where.contractId)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        return matching.slice(skip).map((inv) => ({ id: inv.id }));
      },
      deleteMany: async ({ where }) => {
        const idsToDelete = new Set(where.id.in);
        const initialCount = invocations.length;
        const remaining = invocations.filter((inv) => !idsToDelete.has(inv.id));
        const deletedCount = initialCount - remaining.length;
        invocations.length = 0;
        invocations.push(...remaining);
        return { count: deletedCount };
      },
    },
    contractInvocationGap: {
      deleteMany: async ({ where }) => {
        const initialCount = gaps.length;
        const remaining = gaps.filter((g) => !(g.detectedAt < where.detectedAt.lt));
        const deletedCount = initialCount - remaining.length;
        gaps.length = 0;
        gaps.push(...remaining);
        return { count: deletedCount };
      },
    },
  };

  return { store, operations, snapshots, contracts, invocations, pairings, gaps };
}

test('pruning worker deletes operations older than retention days', async () => {
  const { store, operations } = createMockPruningStore();
  const now = new Date('2026-08-31T12:00:00Z');

  // 100 days old (should be pruned under 90-day retention)
  operations.push({ id: 'op-old', createdAt: new Date('2026-05-20T12:00:00Z') });
  // 10 days old (should be retained)
  operations.push({ id: 'op-recent', createdAt: new Date('2026-08-21T12:00:00Z') });

  const result = await runPruningWorker(
    store,
    { operationsRetentionDays: 90, snapshotsRetentionDays: 0 },
    now,
  );

  assert.equal(result.opsPruned, 1);
  assert.equal(operations.length, 1);
  assert.equal(operations[0]?.id, 'op-recent');
});

test('pruning worker deletes snapshots older than retention days', async () => {
  const { store, snapshots } = createMockPruningStore();
  const now = new Date('2026-08-31T12:00:00Z');

  // 45 days old (should be pruned under 30-day retention)
  snapshots.push({ id: 's-old', capturedAt: new Date('2026-07-15T12:00:00Z') });
  // 5 days old (should be retained)
  snapshots.push({ id: 's-recent', capturedAt: new Date('2026-08-26T12:00:00Z') });

  const result = await runPruningWorker(
    store,
    { operationsRetentionDays: 0, snapshotsRetentionDays: 30 },
    now,
  );

  assert.equal(result.snapshotsPruned, 1);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0]?.id, 's-recent');
});

test('pruning worker prunes contract invocations exceeding per-contract cap', async () => {
  const { store, contracts, invocations } = createMockPruningStore();
  contracts.push({ id: 'c-1' });

  // Add 4 invocations for contract c-1
  invocations.push({ id: 'inv-1', contractId: 'c-1', createdAt: new Date('2026-08-01') });
  invocations.push({ id: 'inv-2', contractId: 'c-1', createdAt: new Date('2026-08-02') });
  invocations.push({ id: 'inv-3', contractId: 'c-1', createdAt: new Date('2026-08-03') });
  invocations.push({ id: 'inv-4', contractId: 'c-1', createdAt: new Date('2026-08-04') });

  const result = await runPruningWorker(store, {
    operationsRetentionDays: 0,
    snapshotsRetentionDays: 0,
    invocationsMaxPerContract: 2,
  });

  assert.equal(result.invocationsPruned, 2);
  assert.equal(invocations.length, 2);
  // The newest 2 (inv-4, inv-3) should be retained
  assert.deepEqual(
    invocations.map((i) => i.id),
    ['inv-3', 'inv-4'],
  );
});

test('pruning worker deletes expired pairings older than 24h', async () => {
  const { store, pairings } = createMockPruningStore();
  const now = new Date('2026-08-31T12:00:00Z');

  // expired 25h ago (should be pruned)
  pairings.push({ id: 'p-expired-old', expiresAt: new Date(now.getTime() - 25 * 60 * 60 * 1000) });
  // expired 2h ago (should be retained)
  pairings.push({
    id: 'p-expired-recent',
    expiresAt: new Date(now.getTime() - 2 * 60 * 60 * 1000),
  });
  // pending (expires in future, should be retained)
  pairings.push({ id: 'p-pending', expiresAt: new Date(now.getTime() + 1 * 60 * 60 * 1000) });

  const result = await runPruningWorker(
    store,
    { operationsRetentionDays: 0, snapshotsRetentionDays: 0 },
    now,
  );

  assert.equal(result.pairingsPruned, 1);
  assert.equal(pairings.length, 2);
  assert.equal(pairings[0]?.id, 'p-expired-recent');
  assert.equal(pairings[1]?.id, 'p-pending');
});

test('pruning worker deletes invocation gaps detected before the operations retention', async () => {
  const { store, gaps } = createMockPruningStore();
  const now = new Date('2026-08-31T12:00:00Z');

  // detected 100 days ago (should be pruned under 90-day operations retention)
  gaps.push({ id: 'g-old', detectedAt: new Date('2026-05-23T12:00:00Z') });
  // detected 10 days ago (should be retained)
  gaps.push({ id: 'g-recent', detectedAt: new Date('2026-08-21T12:00:00Z') });

  const result = await runPruningWorker(
    store,
    { operationsRetentionDays: 90, snapshotsRetentionDays: 0 },
    now,
  );

  assert.equal(result.gapsPruned, 1);
  assert.deepEqual(
    gaps.map((g) => g.id),
    ['g-recent'],
  );
});

test('pruning worker skips deletion when retention is 0 (disabled)', async () => {
  const { store, operations, snapshots, contracts, invocations, pairings, gaps } =
    createMockPruningStore();
  const now = new Date('2026-08-31T12:00:00Z');

  contracts.push({ id: 'c-1' });
  operations.push({ id: 'op-old', createdAt: new Date('2026-01-01T12:00:00Z') });
  snapshots.push({ id: 's-old', capturedAt: new Date('2026-01-01T12:00:00Z') });
  invocations.push({ id: 'inv-1', contractId: 'c-1', createdAt: new Date('2026-01-01') });
  pairings.push({ id: 'p-1', expiresAt: new Date('2026-01-01T12:00:00Z') });
  gaps.push({ id: 'g-1', detectedAt: new Date('2026-01-01T12:00:00Z') });

  const result = await runPruningWorker(
    store,
    { operationsRetentionDays: 0, snapshotsRetentionDays: 0, invocationsMaxPerContract: 0 },
    now,
  );

  assert.equal(result.opsPruned, 0);
  assert.equal(result.snapshotsPruned, 0);
  assert.equal(result.invocationsPruned, 0);
  // Gaps follow the operations retention, so they are kept with it disabled
  assert.equal(result.gapsPruned, 0);
  // Pairings are hardcoded to 24h, so they are always pruned
  assert.equal(result.pairingsPruned, 1);
  assert.equal(operations.length, 1);
  assert.equal(snapshots.length, 1);
  assert.equal(invocations.length, 1);
  assert.equal(gaps.length, 1);
  assert.equal(pairings.length, 0);
});
