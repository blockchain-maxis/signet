import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  runActivityWorker,
  type ActivityStore,
  type ActivityContract,
  type ActivityInvocation,
  type ContractSnapshotCreate,
} from './activity.ts';
import type { UsageDay, UsageGap, UsageStore } from './usage.ts';

const CONTRACT_A: ActivityContract = { id: 'c1', address: 'CAAA', snapshots: [] };
const CONTRACT_B: ActivityContract = { id: 'c2', address: 'CBBB', snapshots: [] };

const HOUR_MS = 60 * 60 * 1000;

/** An invocation `agoMs` before now. */
function inv(txHash: string, agoMs: number): ActivityInvocation {
  return {
    txHash,
    createdAt: new Date(Date.now() - agoMs),
    ledger: 1,
    sourceAccount: 'GAAA',
    successful: true,
  };
}

/** In-memory daily usage and gaps, keyed like the real unique index. */
function memoryUsage(gaps: Record<string, UsageGap[]> = {}) {
  const days = new Map<string, UsageDay & { contractId: string }>();
  let writes = 0;
  const usage: Pick<UsageStore, 'contractInvocationGap' | 'contractUsageDaily'> = {
    contractInvocationGap: { findMany: async ({ where }) => gaps[where.contractId] ?? [] },
    contractUsageDaily: {
      findMany: async ({ where }) =>
        [...days.values()]
          .filter((d) => d.contractId === where.contractId)
          .map(({ contractId: _c, ...d }) => ({ ...d })),
      upsert: async ({ where, create, update }) => {
        writes++;
        const key = `${where.contractId_day.contractId}|${where.contractId_day.day.toISOString()}`;
        const old = days.get(key);
        days.set(key, old ? { ...old, ...update } : { ...create });
      },
    },
  };
  /** Stored rows for a contract, oldest day first, without the contract id. */
  const rows = (contractId: string) =>
    [...days.values()]
      .filter((d) => d.contractId === contractId)
      .sort((a, b) => a.day.getTime() - b.day.getTime())
      .map(({ contractId: _c, ...d }) => ({ ...d, day: d.day.toISOString().slice(0, 10) }));
  return { usage, rows, writes: () => writes };
}

/**
 * In-memory `ActivityStore`. `contracts` is mutable so tests can add one
 * mid-run; `invocations` maps a contract id to its captured rows.
 */
function memoryStore(
  contracts: ActivityContract[],
  invocations: Record<string, ActivityInvocation[]> = {},
): {
  store: ActivityStore;
  snapshots: ContractSnapshotCreate[];
} {
  const snapshots: ContractSnapshotCreate[] = [];
  const store: ActivityStore = {
    contract: { findMany: async () => contracts },
    contractSnapshot: {
      create: async ({ data }) => {
        snapshots.push(data);
      },
    },
    contractInvocation: {
      findMany: async ({ where }) => invocations[where.contractId] ?? [],
    },
    ...memoryUsage().usage,
  };
  return { store, snapshots };
}

test('a contract found between cycles gets its first snapshot on the next run, without a restart', async () => {
  const contracts: ActivityContract[] = [CONTRACT_A];
  const { store, snapshots } = memoryStore(contracts, {
    [CONTRACT_A.id]: [inv('t1', HOUR_MS)],
    [CONTRACT_B.id]: [inv('t2', HOUR_MS)],
  });

  const first = await runActivityWorker(store);
  assert.equal(first.snapshotsWritten, 1);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0]?.contractId, CONTRACT_A.id);

  // Simulate the deployment worker finding a new contract mid-life — from a
  // wallet linked after the indexer started — before this tick's activity
  // pass runs. The store's backing list grows; no restart is involved.
  contracts.push(CONTRACT_B);

  const second = await runActivityWorker(store);
  assert.equal(second.snapshotsWritten, 2, 'both the stale A and the brand-new B get a snapshot');
  assert.ok(snapshots.some((s) => s.contractId === CONTRACT_B.id));
});

test('a contract with a fresh snapshot is skipped', async () => {
  const fresh: ActivityContract = {
    id: 'c3',
    address: 'CFRESH',
    snapshots: [{ capturedAt: new Date() }],
  };
  const { store, snapshots } = memoryStore([fresh], { c3: [inv('t1', HOUR_MS)] });

  const result = await runActivityWorker(store);

  assert.equal(result.snapshotsWritten, 0);
  assert.equal(snapshots.length, 0);
});

test('a contract with a stale snapshot is refreshed', async () => {
  const stale: ActivityContract = {
    id: 'c4',
    address: 'CSTALE',
    snapshots: [{ capturedAt: new Date(Date.now() - 10 * 60 * 1000) }], // 10 min ago
  };
  const { store, snapshots } = memoryStore([stale], { c4: [inv('t1', HOUR_MS)] });

  const result = await runActivityWorker(store);

  assert.equal(result.snapshotsWritten, 1);
  assert.equal(snapshots[0]?.contractId, 'c4');
});

test('counts 24h vs total from invocation rows, with lastActivity and countedSince', async () => {
  const rows = [inv('recent', HOUR_MS), inv('old', 48 * HOUR_MS)];
  const { store, snapshots } = memoryStore([CONTRACT_A], { [CONTRACT_A.id]: rows });

  await runActivityWorker(store);

  assert.equal(snapshots[0]?.txCountTotal, 2);
  assert.equal(snapshots[0]?.txCount24h, 1);
  assert.equal(snapshots[0]?.lastActivity?.toISOString(), rows[0]?.createdAt.toISOString());
  assert.equal(snapshots[0]?.countedSince.toISOString(), rows[1]?.createdAt.toISOString());
});

test('the 24-hour window includes a row just inside it and excludes one just outside', async () => {
  const { store, snapshots } = memoryStore([CONTRACT_A], {
    [CONTRACT_A.id]: [inv('inside', 24 * HOUR_MS - 60_000), inv('outside', 24 * HOUR_MS + 60_000)],
  });

  await runActivityWorker(store);

  assert.equal(snapshots[0]?.txCount24h, 1);
  assert.equal(snapshots[0]?.txCountTotal, 2);
});

test('one transaction with several invocations is counted once', async () => {
  const { store, snapshots } = memoryStore([CONTRACT_A], {
    [CONTRACT_A.id]: [
      inv('same', HOUR_MS),
      inv('same', HOUR_MS),
      inv('same', 2 * HOUR_MS),
      inv('other', 3 * HOUR_MS),
    ],
  });

  await runActivityWorker(store);

  assert.equal(snapshots[0]?.txCountTotal, 2);
  assert.equal(snapshots[0]?.txCount24h, 2);
});

test('a contract with no captured invocations writes no snapshot', async () => {
  const { store, snapshots } = memoryStore([CONTRACT_A]);

  const result = await runActivityWorker(store);

  assert.equal(result.snapshotsWritten, 0);
  assert.equal(snapshots.length, 0);
});

test('totalIsFloor is set when the rows reach the cap, and not below it', async () => {
  const rows = [inv('t1', HOUR_MS), inv('t2', 2 * HOUR_MS), inv('t3', 3 * HOUR_MS)];
  const { store, snapshots } = memoryStore([CONTRACT_A, CONTRACT_B], {
    [CONTRACT_A.id]: rows,
    [CONTRACT_B.id]: rows.slice(0, 2),
  });

  await runActivityWorker(store, { invocationsMaxPerContract: 3 });

  assert.equal(snapshots.find((s) => s.contractId === CONTRACT_A.id)?.totalIsFloor, true);
  assert.equal(snapshots.find((s) => s.contractId === CONTRACT_B.id)?.totalIsFloor, false);
});

test('totalIsFloor stays false when the cap is disabled (0)', async () => {
  const { store, snapshots } = memoryStore([CONTRACT_A], {
    [CONTRACT_A.id]: [inv('t1', HOUR_MS), inv('t2', 2 * HOUR_MS)],
  });

  await runActivityWorker(store, { invocationsMaxPerContract: 0 });

  assert.equal(snapshots[0]?.totalIsFloor, false);
});

test('a store failure logs and writes nothing, and other contracts still run', async () => {
  const snapshots: ContractSnapshotCreate[] = [];
  const store: ActivityStore = {
    contract: { findMany: async () => [CONTRACT_A, CONTRACT_B] },
    contractSnapshot: {
      create: async ({ data }) => {
        snapshots.push(data);
      },
    },
    contractInvocation: {
      findMany: async ({ where }) => {
        if (where.contractId === CONTRACT_A.id) throw new Error('db exploded');
        return [inv('t1', HOUR_MS)];
      },
    },
    ...memoryUsage().usage,
  };

  const result = await runActivityWorker(store);

  assert.equal(result.snapshotsWritten, 1);
  assert.deepEqual(
    snapshots.map((s) => s.contractId),
    [CONTRACT_B.id],
  );
});

// ── Daily usage (#1235) ──────────────────────────────────────────────────────

const NOW = new Date('2026-09-27T12:00:00Z');
const ALICE = 'GALICE';
const BOB = 'GBOB';

/** A captured invocation at an exact time and ledger. */
function call(
  txHash: string,
  at: string,
  ledger: number,
  sourceAccount = ALICE,
  successful = true,
): ActivityInvocation {
  return { txHash, createdAt: new Date(at), ledger, sourceAccount, successful };
}

function usageWorld(rows: ActivityInvocation[], gaps: UsageGap[] = []) {
  const { usage, rows: stored, writes } = memoryUsage({ [CONTRACT_A.id]: gaps });
  const store: ActivityStore = {
    contract: { findMany: async () => [{ ...CONTRACT_A, snapshots: [] }] },
    contractSnapshot: { create: async () => {} },
    contractInvocation: { findMany: async () => rows },
    ...usage,
  };
  return { store, stored: () => stored(CONTRACT_A.id), writes };
}

test('three invocations from two accounts across two UTC days give two rows with the right counts', async () => {
  const { store, stored } = usageWorld([
    call('tx-1', '2026-09-25T08:00:00Z', 100, ALICE),
    call('tx-2', '2026-09-25T23:59:59Z', 110, BOB, false),
    call('tx-3', '2026-09-26T00:00:00Z', 120, ALICE),
  ]);

  const result = await runActivityWorker(store, {}, NOW);

  assert.equal(result.usageDaysWritten, 2);
  assert.deepEqual(stored(), [
    {
      day: '2026-09-25',
      invocations: 2,
      failedInvocations: 1,
      distinctSourceAccounts: 2,
      firstLedger: 100,
      lastLedger: 110,
      // The first captured day: capture may have begun part-way through it.
      partial: true,
    },
    {
      day: '2026-09-26',
      invocations: 1,
      failedInvocations: 0,
      distinctSourceAccounts: 1,
      firstLedger: 120,
      lastLedger: 120,
      partial: false,
    },
  ]);
});

test('running again writes the same rows', async () => {
  const { store, stored, writes } = usageWorld([
    call('tx-1', '2026-09-25T08:00:00Z', 100, ALICE),
    call('tx-2', '2026-09-25T09:00:00Z', 110, BOB),
    call('tx-3', '2026-09-26T10:00:00Z', 120, ALICE),
  ]);

  await runActivityWorker(store, {}, NOW);
  const first = stored();
  const writesAfterFirst = writes();
  const again = await runActivityWorker(store, {}, NOW);

  assert.deepEqual(stored(), first);
  assert.equal(again.usageDaysWritten, 0, 'nothing changed, so nothing is written');
  assert.equal(writes(), writesAfterFirst);
});

test('a day that overlaps a gap is partial, and so is today', async () => {
  const { store, stored } = usageWorld(
    [
      call('tx-1', '2026-09-24T10:00:00Z', 100),
      call('tx-2', '2026-09-25T01:00:00Z', 200),
      call('tx-3', '2026-09-25T22:00:00Z', 300),
      call('tx-4', '2026-09-26T10:00:00Z', 400),
      call('tx-5', '2026-09-27T09:00:00Z', 500),
    ],
    // Ledgers the invocations worker skipped, inside 09-25's captured span.
    [{ fromLedger: 220, toLedger: 260 }],
  );

  await runActivityWorker(store, {}, NOW);

  assert.deepEqual(
    stored().map((d) => [d.day, d.partial]),
    [
      ['2026-09-24', true], // first captured day
      ['2026-09-25', true], // overlaps the gap
      ['2026-09-26', false],
      ['2026-09-27', true], // today
    ],
  );
});

test('a failed roll-up logs and keeps the snapshot', async () => {
  const { store } = usageWorld([call('tx-1', '2026-09-25T08:00:00Z', 100)]);
  const snapshots: ContractSnapshotCreate[] = [];
  store.contractSnapshot = { create: async ({ data }) => void snapshots.push(data) };
  store.contractUsageDaily = {
    ...store.contractUsageDaily,
    upsert: async () => {
      throw new Error('db exploded');
    },
  };

  const result = await runActivityWorker(store, {}, NOW);

  assert.equal(result.snapshotsWritten, 1);
  assert.equal(snapshots.length, 1);
  assert.equal(result.usageDaysWritten, 0);
});
