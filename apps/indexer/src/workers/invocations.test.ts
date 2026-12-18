import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  runInvocationsWorker,
  extractFootprint,
  extractFunctionName,
  extractChangedKeys,
  extractEventsContractIds,
  extractSourceAccount,
  ledgerEntryToLedgerKey,
  type InvocationsStore,
  type InvocationsContract,
  type ContractInvocationCreate,
  type ContractInvocationUpdate,
  type SorobanInvocationsRpc,
} from './invocations.js';
import { scValToNative, xdr } from '@stellar/stellar-sdk';
import { Prisma } from '@signet/db';
import { captureLogs } from '../capture-logs.js';
import claimFixture from '../../../../packages/fixtures/data/claim-get-transaction.json' with { type: 'json' };
import deployFixture from '../../../../packages/fixtures/data/deploy-get-transaction.json' with { type: 'json' };
import sacTransferFixture from '../../../../packages/fixtures/data/sac-transfer-call-get-transaction.json' with { type: 'json' };

// The recorded claim is re-made on every capture (packages/fixtures README) by a
// fresh account that claims for itself, so the source account is whatever
// wallet the claim names rather than a constant.
const CLAIM_WALLET = String(
  scValToNative(
    xdr.TransactionEnvelope.fromXDR(claimFixture.payload.envelopeXdr, 'base64')
      .v1()
      .tx()
      .operations()[0]!
      .body()
      .invokeHostFunctionOp()
      .hostFunction()
      .invokeContract()
      .args()[1]!,
  ),
);

type Gap = { contractId: string; fromLedger: number; toLedger: number; detectedAt: Date };

function createMockStore(contracts: InvocationsContract[] = []) {
  const contractInvocations: Map<string, ContractInvocationCreate> = new Map();
  const gaps: Gap[] = [];
  // Copies, so a run's read-through updates stay inside this store.
  const rows = contracts.map((c) => ({ ...c }));

  const store: InvocationsStore = {
    contract: {
      findMany: async () => rows.map((c) => ({ ...c })),
      update: async ({ where, data }) => {
        rows.find((c) => c.id === where.id)!.invocationsReadThrough = data.invocationsReadThrough;
      },
    },
    contractInvocation: {
      findFirst: async ({ where }) => {
        const matching = Array.from(contractInvocations.values())
          .filter((inv) => inv.contractId === where.contractId)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        if (matching.length === 0) return null;
        return { txHash: matching[0]!.txHash, ledger: matching[0]!.ledger };
      },
      upsert: async ({ where, update, create }) => {
        const existing = contractInvocations.get(where.id);
        if (existing) {
          contractInvocations.set(where.id, {
            ...existing,
            ...update,
          });
        } else {
          contractInvocations.set(where.id, { ...create });
        }
        return contractInvocations.get(where.id);
      },
    },
    contractInvocationGap: {
      // skipDuplicates against the unique index on (contractId, fromLedger).
      createMany: async ({ data }) => {
        let count = 0;
        for (const row of data) {
          const exists = gaps.some(
            (g) => g.contractId === row.contractId && g.fromLedger === row.fromLedger,
          );
          if (!exists) {
            gaps.push({ ...row, detectedAt: new Date() });
            count++;
          }
        }
        return { count };
      },
      updateMany: async ({ where, data }) => {
        const matching = gaps.filter(
          (g) =>
            g.contractId === where.contractId &&
            g.fromLedger === where.fromLedger &&
            g.toLedger < where.toLedger.lt,
        );
        for (const g of matching) Object.assign(g, data);
        return { count: matching.length };
      },
    },
  };

  const readThroughOf = (id: string) => rows.find((c) => c.id === id)!.invocationsReadThrough;
  return { store, contractInvocations, gaps, readThroughOf };
}

/** The gap rows without `detectedAt`, for comparing bounds. */
const boundsOf = (gaps: Gap[]) => gaps.map(({ detectedAt: _detectedAt, ...bounds }) => bounds);

/** Stores one invocation of `contractId` at `ledger`, as an earlier run would have. */
async function seedInvocation(store: InvocationsStore, contractId: string, ledger: number) {
  await store.contractInvocation.upsert({
    where: { id: `seed-${ledger}:${contractId}` },
    update: {} as any,
    create: {
      id: `seed-${ledger}:${contractId}`,
      contractId,
      txHash: `seed-${ledger}`,
      ledger,
      createdAt: new Date(),
      sourceAccount: 'GCWEY...',
      function: 'claim',
      successful: true,
      wasmHash: null,
      readOnly: [],
      readWrite: [],
      changed: Prisma.DbNull,
      eventsContractIds: [],
    },
  });
}

type EventsRequest = { startLedger: number; filters: Array<{ contractIds: string[] }> };

/**
 * An RPC at ledger `tip`, which records each `startLedger` it is asked for.
 * Unless overridden, it finds no events.
 */
function fakeRpc(
  tip: { sequence: number },
  overrides: {
    getEvents?: (request: EventsRequest) => Promise<unknown>;
    getTransaction?: (hash: string) => Promise<unknown>;
  } = {},
) {
  const startLedgers: number[] = [];
  const rpc = {
    getLatestLedger: async () => ({ sequence: tip.sequence }) as any,
    getEvents: async (request: EventsRequest) => {
      startLedgers.push(request.startLedger);
      if (overrides.getEvents) return overrides.getEvents(request);
      return { latestLedger: tip.sequence, events: [] };
    },
    getTransaction: async (hash: string) =>
      overrides.getTransaction ? overrides.getTransaction(hash) : ({ status: 'NOT_FOUND' } as any),
  } as unknown as SorobanInvocationsRpc;
  return { rpc, startLedgers };
}

/** The contract the gap tests watch, read through `readThrough` by earlier runs. */
function gapContract(readThrough: number | null): InvocationsContract {
  return {
    id: 'contract-1',
    address: 'CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN',
    wasmHash: null,
    invocationsReadThrough: readThrough,
  };
}
const GAP_ADDRESS = gapContract(null).address;

test('extracts sourceAccount, footprint, functionName, changedKeys, and eventsContractIds correctly from fixtures', () => {
  const claimEnv = xdr.TransactionEnvelope.fromXDR(claimFixture.payload.envelopeXdr, 'base64');
  const claimTx = claimEnv.v1().tx();
  const regAddress = 'CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN';

  const sourceAccount = extractSourceAccount(claimEnv);
  assert.equal(sourceAccount, CLAIM_WALLET);

  const { readOnly, readWrite } = extractFootprint(claimTx);
  assert.equal(readOnly.length, 1);
  assert.equal(readWrite.length, 3);

  const fnName = extractFunctionName(claimTx, regAddress);
  assert.equal(fnName, 'claim');

  const otherFnName = extractFunctionName(claimTx, 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
  assert.equal(otherFnName, null);

  const changed = extractChangedKeys(claimFixture.payload.resultMetaXdr);
  assert.ok(changed !== null);
  assert.equal(changed.length, 6);

  const eventsContractIds = extractEventsContractIds(claimFixture.payload.resultMetaXdr);
  assert.ok(eventsContractIds.includes('CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN'));
  // The native SAC only charged and refunded the fee (transaction-level events): not a contract this call ran.
  assert.ok(!eventsContractIds.includes('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC'));
});

test('extractChangedKeys keeps every recognized key even when one change has an unsupported LedgerKey arm', () => {
  // A configSetting entry change has no LedgerKey mapping in ledgerEntryToLedgerKey.
  // One such change anywhere in the transaction must not wipe out the contractData
  // keys already found — `changed: null` is reserved for "meta wasn't available".
  const contractId = Buffer.alloc(32, 1);
  const contractDataEntry = new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 1,
    data: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        contract: xdr.ScAddress.scAddressTypeContract(contractId as unknown as Parameters<typeof xdr.ScAddress.scAddressTypeContract>[0]),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent(),
        val: xdr.ScVal.scvVoid(),
        ext: new xdr.ExtensionPoint(0),
      }),
    ),
    ext: new xdr.LedgerEntryExt(0),
  });
  const configSettingEntry = new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 1,
    data: xdr.LedgerEntryData.configSetting(
      xdr.ConfigSettingEntry.configSettingContractMaxSizeBytes(1000),
    ),
    ext: new xdr.LedgerEntryExt(0),
  });

  const meta = new xdr.TransactionMeta(
    3,
    new xdr.TransactionMetaV3({
      ext: new xdr.ExtensionPoint(0),
      txChangesBefore: [
        xdr.LedgerEntryChange.ledgerEntryCreated(contractDataEntry),
        xdr.LedgerEntryChange.ledgerEntryCreated(configSettingEntry),
      ],
      operations: [],
      txChangesAfter: [],
      sorobanMeta: null,
    }),
  );

  const changed = extractChangedKeys(meta);
  assert.ok(changed !== null, 'one unsupported arm must not turn the whole result into null');
  assert.equal(changed.length, 1, 'the contractData key is still captured');
});

test('runInvocationsWorker upserts invocations idempotently', async () => {
  const contract: InvocationsContract = {
    id: 'contract-1',
    address: 'CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN',
    wasmHash: 'abc123wasmhash',
    invocationsReadThrough: null,
  };
  const { store, contractInvocations } = createMockStore([contract]);

  const mockRpc = {
    getLatestLedger: async () => ({ sequence: 4887004 } as any),
    getEvents: async () => ({
      latestLedger: 4887004,
      events: [
        {
          ledger: claimFixture.payload.ledger,
          txHash: claimFixture.payload.txHash,
        } as any,
      ],
    }),
    getTransaction: async (hash: string) => {
      if (hash === claimFixture.payload.txHash) {
        return claimFixture.payload as any;
      }
      return { status: 'NOT_FOUND' } as any;
    },
  } as unknown as SorobanInvocationsRpc;

  // First run
  const res1 = await runInvocationsWorker(mockRpc, { eventWindowLedgers: 8000 }, store);
  assert.equal(res1.invocationsUpserted, 1);
  assert.equal(contractInvocations.size, 1);

  const record = contractInvocations.get(`${claimFixture.payload.txHash}:${contract.id}`);
  assert.ok(record);
  assert.equal(record.contractId, 'contract-1');
  assert.equal(record.sourceAccount, CLAIM_WALLET);
  assert.equal(record.function, 'claim');
  assert.equal(record.successful, true);
  assert.equal(record.wasmHash, 'abc123wasmhash');
  assert.equal(record.readOnly.length, 1);
  assert.equal(record.readWrite.length, 3);
  assert.ok(Array.isArray(record.changed) && record.changed.length === 6);
  // A self-only call: decoded, and no edges.
  assert.deepEqual(record.callEdges, []);

  // Second run (idempotency)
  const res2 = await runInvocationsWorker(mockRpc, { eventWindowLedgers: 8000 }, store);
  assert.equal(contractInvocations.size, 1);
});

test('runInvocationsWorker respects cursor and skips already scanned ledgers', async () => {
  const contract: InvocationsContract = {
    id: 'contract-1',
    address: 'CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN',
    wasmHash: null,
    invocationsReadThrough: null,
  };
  const { store } = createMockStore([contract]);

  // Pre-seed an invocation at latest ledger 4887004
  await store.contractInvocation.upsert({
    where: { id: 'existing-tx:0' },
    update: {} as any,
    create: {
      id: 'existing-tx:0',
      contractId: 'contract-1',
      txHash: 'existing-tx',
      ledger: 4887004,
      createdAt: new Date(),
      sourceAccount: 'GCWEY...',
      function: 'claim',
      successful: true,
      wasmHash: null,
      readOnly: [],
      readWrite: [],
      changed: Prisma.DbNull,
      eventsContractIds: [],
    },
  });

  let eventsCalled = false;
  const mockRpc = {
    getLatestLedger: async () => ({ sequence: 4887004 } as any),
    getEvents: async () => {
      eventsCalled = true;
      return { latestLedger: 4887004, events: [] };
    },
    getTransaction: async () => ({ status: 'NOT_FOUND' } as any),
  } as unknown as SorobanInvocationsRpc;

  const res = await runInvocationsWorker(mockRpc, { eventWindowLedgers: 8000 }, store);
  assert.equal(res.invocationsUpserted, 0);
  // startLedger is 4887005 > 4887004, so getEvents is skipped
  assert.equal(eventsCalled, false);
});

test('runInvocationsWorker skips expired hash when RPC returns NOT_FOUND', async () => {
  const contract: InvocationsContract = {
    id: 'contract-1',
    address: 'CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN',
    wasmHash: null,
    invocationsReadThrough: null,
  };
  const { store, contractInvocations } = createMockStore([contract]);

  const mockRpc = {
    getLatestLedger: async () => ({ sequence: 4887004 } as any),
    getEvents: async () => ({
      latestLedger: 4887004,
      events: [{ ledger: 4880000, txHash: 'expired-tx-hash' } as any],
    }),
    getTransaction: async () => ({ status: 'NOT_FOUND' } as any),
  } as unknown as SorobanInvocationsRpc;

  const res = await runInvocationsWorker(mockRpc, { eventWindowLedgers: 8000 }, store);
  assert.equal(res.invocationsUpserted, 0);
  assert.equal(contractInvocations.size, 0);
});

test('runInvocationsWorker handles malformed XDR gracefully by logging and skipping', async () => {
  const contract: InvocationsContract = {
    id: 'contract-1',
    address: 'CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN',
    wasmHash: null,
    invocationsReadThrough: null,
  };
  const { store, contractInvocations } = createMockStore([contract]);

  const mockRpc = {
    getLatestLedger: async () => ({ sequence: 4887004 } as any),
    getEvents: async () => ({
      latestLedger: 4887004,
      events: [{ ledger: 4880000, txHash: 'malformed-tx-hash' } as any],
    }),
    getTransaction: async () =>
      ({
        status: 'SUCCESS',
        txHash: 'malformed-tx-hash',
        ledger: 4880000,
        createdAt: '1790413437',
        envelopeXdr: 'INVALID_BASE64_NOT_XDR',
        resultMetaXdr: 'INVALID_META',
      }) as any,
  } as unknown as SorobanInvocationsRpc;

  // Should not throw, should log warning and continue
  const res = await runInvocationsWorker(mockRpc, { eventWindowLedgers: 8000 }, store);
  assert.equal(res.invocationsUpserted, 0);
  assert.equal(contractInvocations.size, 0);
});

test('runInvocationsWorker persists callEdges and names the function of a sub-call target', async () => {
  const LENDING = 'CBXZBQ6NW3TGPGLTR4JCG2VPVWFLCCHKDW75NJIXYXV7CJLNUO64VTFC';
  const SAC = 'CBM44TNMCPYIFJO4PSMDZA7IXKJRRNHA6EOWNWI3X4V47DDC7WQXXD3E';
  const FOREIGN = 'CAITA5YIDBY4WQU7C5DUOM2P6BWZDFCKFCGOSUVDHZH3O3T7XKOAYOZR';
  const lending: InvocationsContract = {
    id: 'lending',
    address: LENDING,
    wasmHash: 'wasm-lending',
    invocationsReadThrough: null,
  };
  const sac: InvocationsContract = {
    id: 'sac',
    address: SAC,
    wasmHash: 'wasm-sac',
    invocationsReadThrough: null,
  };
  const { store, contractInvocations } = createMockStore([lending, sac]);
  const tx = sacTransferFixture.payload;

  const mockRpc = {
    getLatestLedger: async () => ({ sequence: tx.ledger + 10 } as any),
    getEvents: async () => ({ latestLedger: tx.ledger + 10, events: [{ ledger: tx.ledger, txHash: tx.txHash } as any] }),
    getTransaction: async () => tx as any,
  } as unknown as SorobanInvocationsRpc;

  // Scan both contracts in one run: both get independent rows keyed on `${txHash}:${contractId}`
  const res1 = await runInvocationsWorker(mockRpc, { eventWindowLedgers: 8000 }, store);
  assert.equal(res1.invocationsUpserted, 2);
  assert.equal(contractInvocations.size, 2);

  const lendingRow = contractInvocations.get(`${tx.txHash}:${lending.id}`)!;
  assert.ok(lendingRow);
  assert.equal(lendingRow.contractId, 'lending');
  assert.equal(lendingRow.function, 'repay_obligation_liquidity');
  assert.equal(lendingRow.wasmHash, 'wasm-lending');
  assert.deepEqual(lendingRow.callEdges, [
    { from: LENDING, to: SAC, function: 'transfer', evidence: 'auth-tree' },
    { from: LENDING, to: FOREIGN, evidence: 'footprint' },
  ]);
  assert.deepEqual([...lendingRow.eventsContractIds].sort(), [LENDING, SAC].sort());

  const sacRow = contractInvocations.get(`${tx.txHash}:${sac.id}`)!;
  assert.ok(sacRow);
  assert.equal(sacRow.contractId, 'sac');
  // Reached only as a sub-call: the auth tree names the function (#417's null rows).
  assert.equal(sacRow.function, 'transfer');
  assert.equal(sacRow.wasmHash, 'wasm-sac');
  assert.deepEqual(sacRow.callEdges, []);

  // A second run changes neither (idempotent)
  const res2 = await runInvocationsWorker(mockRpc, { eventWindowLedgers: 8000 }, store);
  assert.equal(contractInvocations.size, 2);
  const lendingRow2 = contractInvocations.get(`${tx.txHash}:${lending.id}`)!;
  const sacRow2 = contractInvocations.get(`${tx.txHash}:${sac.id}`)!;
  assert.deepEqual(lendingRow2, lendingRow);
  assert.deepEqual(sacRow2, sacRow);
});

test('runInvocationsWorker records a gap when the stored invocation is outside the window', async () => {
  // 20,000 ledgers behind the tip, with a window of 8,000: the indexer last read
  // this contract when that invocation was stored, then was down.
  const { store, gaps, readThroughOf } = createMockStore([gapContract(80_000)]);
  await seedInvocation(store, 'contract-1', 80_000);
  const { rpc, startLedgers } = fakeRpc({ sequence: 100_000 });

  const { result: res, lines } = await captureLogs(() =>
    runInvocationsWorker(rpc, { eventWindowLedgers: 8_000 }, store),
  );

  // The read starts at the window's edge, and everything between the stored
  // invocation and that edge is recorded as never read.
  assert.deepEqual(startLedgers, [92_000]);
  assert.deepEqual(boundsOf(gaps), [
    { contractId: 'contract-1', fromLedger: 80_001, toLedger: 91_999 },
  ]);
  assert.equal(res.gapsRecorded, 1);
  assert.deepEqual(
    lines.filter((l) => l.message === 'invocations.gap'),
    [
      {
        level: 'warn',
        message: 'invocations.gap',
        fields: { contract: GAP_ADDRESS, fromLedger: 80_001, toLedger: 91_999 },
      },
    ],
  );
  assert.equal(readThroughOf('contract-1'), 100_000);
});

test('runInvocationsWorker records no gap for a contract inside the window', async () => {
  const { store, gaps } = createMockStore([gapContract(99_994)]);
  await seedInvocation(store, 'contract-1', 95_000);
  const { rpc, startLedgers } = fakeRpc({ sequence: 100_000 });

  const { result: res, lines } = await captureLogs(() =>
    runInvocationsWorker(rpc, { eventWindowLedgers: 8_000 }, store),
  );

  assert.deepEqual(startLedgers, [95_001]);
  assert.deepEqual(gaps, []);
  assert.equal(res.gapsRecorded, 0);
  assert.equal(lines.filter((l) => l.message === 'invocations.gap').length, 0);
});

test('runInvocationsWorker records no gap on a first read', async () => {
  const { store, gaps, readThroughOf } = createMockStore([gapContract(null)]);
  const { rpc, startLedgers } = fakeRpc({ sequence: 100_000 });

  const { result: res, lines } = await captureLogs(() =>
    runInvocationsWorker(rpc, { eventWindowLedgers: 8_000 }, store),
  );

  // No stored invocation: the read starts at the window's edge, with nothing skipped.
  assert.deepEqual(startLedgers, [92_000]);
  assert.deepEqual(gaps, []);
  assert.equal(res.gapsRecorded, 0);
  assert.equal(lines.filter((l) => l.message === 'invocations.gap').length, 0);
  assert.equal(readThroughOf('contract-1'), 100_000);
});

test('runInvocationsWorker records a gap for a contract read before that has no invocations yet', async () => {
  // Read through 100,000 and found nothing, then the indexer was down.
  const { store, gaps } = createMockStore([gapContract(100_000)]);
  const { rpc, startLedgers } = fakeRpc({ sequence: 120_000 });

  const { result: res } = await captureLogs(() =>
    runInvocationsWorker(rpc, { eventWindowLedgers: 8_000 }, store),
  );

  assert.deepEqual(startLedgers, [112_000]);
  assert.deepEqual(boundsOf(gaps), [
    { contractId: 'contract-1', fromLedger: 100_001, toLedger: 111_999 },
  ]);
  assert.equal(res.gapsRecorded, 1);
});

test('runInvocationsWorker records no gap for a contract that went quiet while the indexer ran', async () => {
  // The tick before read this contract from 80,001 to 88,000 and found nothing.
  const { store, gaps, readThroughOf } = createMockStore([gapContract(88_000)]);
  await seedInvocation(store, 'contract-1', 80_000);
  const { rpc, startLedgers } = fakeRpc({ sequence: 88_006 });

  const { result: res, lines } = await captureLogs(() =>
    runInvocationsWorker(rpc, { eventWindowLedgers: 8_000 }, store),
  );

  // The resume point has just left the window, so the read jumps to its edge,
  // but every ledger it jumps over was read by the tick before.
  assert.deepEqual(startLedgers, [80_006]);
  assert.deepEqual(gaps, []);
  assert.equal(res.gapsRecorded, 0);
  assert.equal(lines.filter((l) => l.message === 'invocations.gap').length, 0);
  assert.equal(readThroughOf('contract-1'), 88_006);
});

test('runInvocationsWorker records a second outage of a contract that stays quiet', async () => {
  const { store, gaps } = createMockStore([gapContract(80_000)]);
  await seedInvocation(store, 'contract-1', 80_000);
  const tip = { sequence: 100_000 };
  const { rpc } = fakeRpc(tip);
  await captureLogs(() => runInvocationsWorker(rpc, { eventWindowLedgers: 8_000 }, store));

  // Down again from 100,000 to 120,000. The newest stored invocation is still
  // at 80,000, but only what came after the last read is new.
  tip.sequence = 120_000;
  const { result: res } = await captureLogs(() =>
    runInvocationsWorker(rpc, { eventWindowLedgers: 8_000 }, store),
  );

  assert.deepEqual(boundsOf(gaps), [
    { contractId: 'contract-1', fromLedger: 80_001, toLedger: 91_999 },
    { contractId: 'contract-1', fromLedger: 100_001, toLedger: 111_999 },
  ]);
  assert.equal(res.gapsRecorded, 1);
});

test('runInvocationsWorker records no gap for a contract indexed before the read-through existed, and saves it', async () => {
  const { store, gaps, readThroughOf } = createMockStore([gapContract(null)]);
  await seedInvocation(store, 'contract-1', 80_000);
  const { rpc } = fakeRpc({ sequence: 100_000 });

  const { result: res } = await captureLogs(() =>
    runInvocationsWorker(rpc, { eventWindowLedgers: 8_000 }, store),
  );

  // Without a read-through a stretch never read cannot be told from one read
  // and empty, so this run only saves it.
  assert.deepEqual(gaps, []);
  assert.equal(res.gapsRecorded, 0);
  assert.equal(readThroughOf('contract-1'), 100_000);
});

test('runInvocationsWorker leaves the read-through and the gap to the next run when a read fails', async () => {
  const { store, gaps, readThroughOf } = createMockStore([gapContract(80_000)]);
  await seedInvocation(store, 'contract-1', 80_000);
  const tip = { sequence: 100_000 };
  let failNext = true;
  const { rpc } = fakeRpc(tip, {
    getEvents: async () => {
      if (failNext) {
        failNext = false;
        throw new Error('rpc rejected the request');
      }
      return { latestLedger: tip.sequence, events: [] };
    },
  });

  const { result: failed } = await captureLogs(() =>
    runInvocationsWorker(rpc, { eventWindowLedgers: 8_000 }, store),
  );
  assert.deepEqual(gaps, []);
  assert.equal(failed.gapsRecorded, 0);
  assert.equal(readThroughOf('contract-1'), 80_000);

  tip.sequence = 100_006;
  const { result: res } = await captureLogs(() =>
    runInvocationsWorker(rpc, { eventWindowLedgers: 8_000 }, store),
  );
  assert.deepEqual(boundsOf(gaps), [
    { contractId: 'contract-1', fromLedger: 80_001, toLedger: 92_005 },
  ]);
  assert.equal(res.gapsRecorded, 1);
  assert.equal(readThroughOf('contract-1'), 100_006);
});

test('runInvocationsWorker extends the gap when its run failed before the read-through was saved', async () => {
  const { store, gaps, readThroughOf } = createMockStore([gapContract(80_000)]);
  await seedInvocation(store, 'contract-1', 80_000);
  const upsert = store.contractInvocation.upsert;
  let failStore = true;
  store.contractInvocation.upsert = async (args) => {
    if (failStore) {
      failStore = false;
      throw new Error('database unavailable');
    }
    return upsert(args);
  };
  const tip = { sequence: 100_000 };
  let events = [{ ledger: 95_000, txHash: claimFixture.payload.txHash }];
  const { rpc } = fakeRpc(tip, {
    getEvents: async () => ({ latestLedger: tip.sequence, events }),
    getTransaction: async () => claimFixture.payload,
  });

  // The gap is written, then storing the invocation the read found fails.
  await captureLogs(() => runInvocationsWorker(rpc, { eventWindowLedgers: 8_000 }, store));
  assert.deepEqual(boundsOf(gaps), [
    { contractId: 'contract-1', fromLedger: 80_001, toLedger: 91_999 },
  ]);
  assert.equal(readThroughOf('contract-1'), 80_000);
  const firstDetected = gaps[0]!.detectedAt;

  // What that run fetched from 92,000 was never stored, so the same gap now
  // runs to the new edge.
  tip.sequence = 100_720;
  events = [];
  const { result: res, lines } = await captureLogs(() =>
    runInvocationsWorker(rpc, { eventWindowLedgers: 8_000 }, store),
  );

  assert.deepEqual(boundsOf(gaps), [
    { contractId: 'contract-1', fromLedger: 80_001, toLedger: 92_719 },
  ]);
  assert.ok(gaps[0]!.detectedAt > firstDetected, 'detectedAt moves with toLedger');
  assert.equal(res.gapsRecorded, 0);
  assert.equal(lines.filter((l) => l.message === 'invocations.gap').length, 0);
  assert.deepEqual(
    lines.filter((l) => l.message === 'invocations.gapExtended').map((l) => l.fields),
    [{ contract: GAP_ADDRESS, fromLedger: 80_001, toLedger: 92_719 }],
  );
  assert.equal(readThroughOf('contract-1'), 100_720);
});

test('runInvocationsWorker keeps the gap of a busy contract to that contract', async () => {
  const BUSY = 'CBXZBQ6NW3TGPGLTR4JCG2VPVWFLCCHKDW75NJIXYXV7CJLNUO64VTFC';
  const busy: InvocationsContract = {
    id: 'busy',
    address: BUSY,
    wasmHash: null,
    invocationsReadThrough: null,
  };
  // The quiet contract was read through 88,000 by the tick before.
  const { store, gaps, readThroughOf } = createMockStore([busy, gapContract(88_000)]);
  await seedInvocation(store, 'contract-1', 80_000);
  const tip = { sequence: 88_006 };
  const { rpc } = fakeRpc(tip, {
    // The busy contract fills every page within a few ledgers of where it starts.
    getEvents: async ({ startLedger, filters }) => ({
      latestLedger: tip.sequence,
      events:
        filters[0]!.contractIds[0] === BUSY
          ? Array.from({ length: 100 }, () => ({ ledger: startLedger + 4, txHash: 'busy' }))
          : [],
    }),
  });

  await captureLogs(() => runInvocationsWorker(rpc, { eventWindowLedgers: 8_000 }, store));
  tip.sequence = 88_012;
  await captureLogs(() => runInvocationsWorker(rpc, { eventWindowLedgers: 8_000 }, store));

  // The first run read the busy contract only to 80,009, and the window's edge
  // has since passed it: those two ledgers are its own gap. The quiet contract
  // was read to the tip both times, so it has none.
  assert.equal(readThroughOf('busy'), 80_012 + 4 - 1);
  assert.equal(readThroughOf('contract-1'), 88_012);
  assert.deepEqual(boundsOf(gaps), [{ contractId: 'busy', fromLedger: 80_010, toLedger: 80_011 }]);
});

test('runInvocationsWorker saves the read-through of the node that answered', async () => {
  const { store, readThroughOf } = createMockStore([gapContract(null)]);
  // The node serving getEvents is ten ledgers behind the one that gave the tip.
  const { rpc } = fakeRpc(
    { sequence: 100_000 },
    {
      getEvents: async () => ({ latestLedger: 99_990, events: [] }),
    },
  );

  await captureLogs(() => runInvocationsWorker(rpc, { eventWindowLedgers: 8_000 }, store));

  assert.equal(readThroughOf('contract-1'), 99_990);
});
