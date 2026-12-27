import { test } from 'node:test';
import assert from 'node:assert/strict';
import { xdr, Address, Contract, rpc } from '@stellar/stellar-sdk';
import {
  attributeUpgrade,
  instanceWasmChange,
  MAX_UPGRADE_CANDIDATES,
  runExecutableRefreshWorker,
  type ExecutableRefreshContract,
  type ExecutableRefreshStore,
  type SorobanRpcLike,
  type WasmVersionAttribution,
} from './executable-refresh.js';
import type { IndexerConfig } from '../config.js';

const CONFIG: IndexerConfig = {
  databaseUrl: 'postgresql://mock',
  network: 'testnet',
  horizonUrl: 'https://mock-horizon',
  rpcUrl: 'https://mock-rpc',
  tickIntervalMs: 30_000,
  logLevel: 'info',
  runOnce: false,
  attestationRegistryId: '',
  registryContractId: '',
  eventWindowLedgers: 8_000,
  operationsRetentionDays: 90,
  snapshotsRetentionDays: 30,
  usageRetentionDays: 0,
  captureInvocations: true,
  invocationsMaxPerContract: 1000,
  pruneIntervalMs: 3_600_000,
  executableRefreshIntervalMs: 21_600_000, // 6h
  metricsPort: null,
  metricsHost: '127.0.0.1',
  livenessMaxAgeMs: 120_000,
};

interface VersionRecord extends Partial<WasmVersionAttribution> {
  id: string;
  contractId: string;
  wasmHash: string;
  observedLedger: number;
}

/** A captured invocation, as the refresh worker queries them. */
interface InvocationRecord {
  contractId: string;
  txHash: string;
  ledger: number;
  createdAt: Date;
  sourceAccount: string;
  successful: boolean;
  changed: string[] | null;
}

/** No case without upgrade candidates may fetch a transaction. */
const noTransactions: SorobanRpcLike['getTransaction'] = async (hash) => {
  throw new Error(`unexpected getTransaction(${hash})`);
};

interface UpdateRecord {
  where: { id: string };
  data: {
    wasmHash?: string | null;
    wasmHashCheckedAt: Date;
    executableType?: string | null;
  };
}

function createMemoryStore(
  initialContracts: ExecutableRefreshContract[],
  invocations: InvocationRecord[] = [],
) {
  const contracts = new Map<string, ExecutableRefreshContract>();
  for (const c of initialContracts) {
    contracts.set(c.id, { ...c });
  }

  const versions: VersionRecord[] = [];
  const updates: UpdateRecord[] = [];
  const invocationQueries: Parameters<
    ExecutableRefreshStore['contractInvocation']['findMany']
  >[0][] = [];

  const store: ExecutableRefreshStore = {
    contract: {
      findMany: async ({ where }) => {
        const results: ExecutableRefreshContract[] = [];
        for (const c of contracts.values()) {
          const isNull = c.wasmHashCheckedAt === null;
          const isOlder =
            where.OR[1].wasmHashCheckedAt?.lte &&
            c.wasmHashCheckedAt !== null &&
            c.wasmHashCheckedAt <= where.OR[1].wasmHashCheckedAt.lte;
          if (isNull || isOlder) {
            results.push({ ...c });
          }
        }
        return results;
      },
      update: async ({ where, data }) => {
        updates.push({ where, data: { ...data } });
        const c = contracts.get(where.id);
        if (!c) throw new Error(`Contract not found: ${where.id}`);
        if (data.wasmHash !== undefined) {
          c.wasmHash = data.wasmHash;
        }
        if (data.wasmHashCheckedAt !== undefined) {
          c.wasmHashCheckedAt = data.wasmHashCheckedAt;
        }
        if (data.executableType !== undefined) {
          c.executableType = data.executableType;
        }
      },
    },
    contractWasmVersion: {
      upsert: async ({ where, create }) => {
        const existing = versions.find(
          (v) =>
            v.contractId === where.contractId_wasmHash.contractId &&
            v.wasmHash === where.contractId_wasmHash.wasmHash,
        );
        if (!existing) {
          versions.push({
            id: `v-${versions.length + 1}`,
            contractId: create.contractId,
            wasmHash: create.wasmHash,
            observedLedger: create.observedLedger,
            ...(create.attribution
              ? {
                  upgradeTxHash: create.upgradeTxHash,
                  upgradeLedger: create.upgradeLedger,
                  upgradedBy: create.upgradedBy,
                  attribution: create.attribution,
                }
              : {}),
          });
        }
      },
    },
    contractInvocation: {
      // What Postgres does for the worker's query: `array_contains` on a JSON
      // array is containment, and `gt` on createdAt is strict.
      findMany: async (args) => {
        invocationQueries.push(args);
        const { where } = args;
        return invocations
          .filter(
            (i) =>
              i.contractId === where.contractId &&
              i.successful === where.successful &&
              (!where.createdAt || i.createdAt > where.createdAt.gt) &&
              where.changed.array_contains.every((k) => i.changed?.includes(k)),
          )
          .sort((a, b) => b.ledger - a.ledger || b.createdAt.getTime() - a.createdAt.getTime())
          .slice(0, args.take)
          .map(({ txHash, ledger, sourceAccount }) => ({ txHash, ledger, sourceAccount }));
      },
    },
  };

  return { store, contracts, versions, updates, invocationQueries };
}

function makeSacEntry(addressStr: string): { key: xdr.LedgerKey; val: xdr.LedgerEntryData } {
  const exec = xdr.ContractExecutable.contractExecutableStellarAsset();
  const instance = new xdr.ScContractInstance({ executable: exec, storage: null });
  const scVal = xdr.ScVal.scvContractInstance(instance);
  const addr = Address.fromString(addressStr);
  const data = new xdr.ContractDataEntry({
    contract: addr.toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent(),
    val: scVal,
    ext: new xdr.ExtensionPoint(0),
  });
  const entryData = xdr.LedgerEntryData.contractData(data);
  const key = new Contract(addressStr).getFootprint();
  return { key, val: entryData };
}

function makeWasmEntry(
  addressStr: string,
  wasmHashHex: string,
): { key: xdr.LedgerKey; val: xdr.LedgerEntryData } {
  const hash = Buffer.from(wasmHashHex, 'hex');
  const exec = xdr.ContractExecutable.contractExecutableWasm(hash);
  const instance = new xdr.ScContractInstance({ executable: exec, storage: null });
  const scVal = xdr.ScVal.scvContractInstance(instance);
  const addr = Address.fromString(addressStr);
  const data = new xdr.ContractDataEntry({
    contract: addr.toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent(),
    val: scVal,
    ext: new xdr.ExtensionPoint(0),
  });
  const entryData = xdr.LedgerEntryData.contractData(data);
  const key = new Contract(addressStr).getFootprint();
  return { key, val: entryData };
}

const CONTRACT_A = 'CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN';
const CONTRACT_B = 'CCZ54NTEOVL2DKWCGJA5XHTHOGRDS7JHFKYWEC6QH2IMZLYNM3FBFKDG';
const HASH_1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HASH_2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const HASH_3 = 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';

test('a row with executableType: null and a WASM instance ends up with "wasm" and the hash', async () => {
  const { store, contracts, versions } = createMemoryStore([
    {
      id: 'c1',
      address: CONTRACT_A,
      wasmHash: null,
      wasmHashCheckedAt: null,
      executableType: null,
    },
  ]);

  const mockRpc: SorobanRpcLike = {
    getTransaction: noTransactions,
    getLedgerEntries: async () => ({
      latestLedger: 1000,
      entries: [makeWasmEntry(CONTRACT_A, HASH_1)],
    }),
  };

  const now = new Date('2026-09-26T12:00:00Z');
  const result = await runExecutableRefreshWorker(mockRpc, CONFIG, store, now);

  assert.equal(result.contractsChecked, 1);
  assert.equal(result.wasmChanged, 1);
  assert.equal(result.missingEntries, 0);

  const updated = contracts.get('c1')!;
  assert.equal(updated.wasmHash, HASH_1);
  assert.equal(updated.executableType, 'wasm');
  assert.equal(updated.wasmHashCheckedAt?.toISOString(), now.toISOString());

  assert.equal(versions.length, 1);
  assert.equal(versions[0]!.contractId, 'c1');
  assert.equal(versions[0]!.wasmHash, HASH_1);
  assert.equal(versions[0]!.observedLedger, 1000);
});

test('a row with null and a SAC instance ends up with "stellar_asset", wasmHash still null, and no version row', async () => {
  const { store, contracts, versions } = createMemoryStore([
    {
      id: 'c1',
      address: CONTRACT_A,
      wasmHash: null,
      wasmHashCheckedAt: null,
      executableType: null,
    },
  ]);

  const mockRpc: SorobanRpcLike = {
    getTransaction: noTransactions,
    getLedgerEntries: async () => ({
      latestLedger: 1000,
      entries: [makeSacEntry(CONTRACT_A)],
    }),
  };

  const now = new Date('2026-09-26T12:00:00Z');
  const result = await runExecutableRefreshWorker(mockRpc, CONFIG, store, now);

  assert.equal(result.contractsChecked, 1);
  assert.equal(result.wasmChanged, 0);
  assert.equal(result.missingEntries, 0);

  const updated = contracts.get('c1')!;
  assert.equal(updated.wasmHash, null);
  assert.equal(updated.executableType, 'stellar_asset');
  assert.equal(updated.wasmHashCheckedAt?.toISOString(), now.toISOString());

  assert.equal(versions.length, 0);
});

test('an already-typed row is not rewritten with executableType', async () => {
  const prevCheckedAt = new Date('2026-09-26T00:00:00Z');
  const { store, contracts, versions, updates } = createMemoryStore([
    {
      id: 'c1',
      address: CONTRACT_A,
      wasmHash: HASH_1,
      wasmHashCheckedAt: prevCheckedAt,
      executableType: 'wasm',
    },
  ]);

  const mockRpc: SorobanRpcLike = {
    getTransaction: noTransactions,
    getLedgerEntries: async () => ({
      latestLedger: 1050,
      entries: [makeWasmEntry(CONTRACT_A, HASH_1)],
    }),
  };

  const now = new Date('2026-09-26T12:00:00Z');
  const result = await runExecutableRefreshWorker(mockRpc, CONFIG, store, now);

  assert.equal(result.contractsChecked, 1);
  assert.equal(result.wasmChanged, 0);
  assert.equal(result.missingEntries, 0);

  const updated = contracts.get('c1')!;
  assert.equal(updated.executableType, 'wasm');
  assert.equal(updated.wasmHash, HASH_1);
  assert.equal(updated.wasmHashCheckedAt?.toISOString(), now.toISOString());
  assert.equal(versions.length, 0);

  assert.equal(updates.length, 1);
  assert.equal(updates[0]!.data.executableType, undefined);
});

test('a null hash gets backfilled', async () => {
  const { store, contracts, versions } = createMemoryStore([
    {
      id: 'c1',
      address: CONTRACT_A,
      wasmHash: null,
      wasmHashCheckedAt: null,
    },
  ]);

  const mockRpc: SorobanRpcLike = {
    getTransaction: noTransactions,
    getLedgerEntries: async () => ({
      latestLedger: 1000,
      entries: [makeWasmEntry(CONTRACT_A, HASH_1)],
    }),
  };

  const now = new Date('2026-09-26T12:00:00Z');
  const result = await runExecutableRefreshWorker(mockRpc, CONFIG, store, now);

  assert.equal(result.contractsChecked, 1);
  assert.equal(result.wasmChanged, 1);
  assert.equal(result.missingEntries, 0);

  const updated = contracts.get('c1')!;
  assert.equal(updated.wasmHash, HASH_1);
  assert.equal(updated.wasmHashCheckedAt?.toISOString(), now.toISOString());

  assert.equal(versions.length, 1);
  assert.equal(versions[0]!.contractId, 'c1');
  assert.equal(versions[0]!.wasmHash, HASH_1);
  assert.equal(versions[0]!.observedLedger, 1000);
});

test('an unchanged hash only bumps wasmHashCheckedAt', async () => {
  const prevCheckedAt = new Date('2026-09-26T00:00:00Z');
  const { store, contracts, versions } = createMemoryStore([
    {
      id: 'c1',
      address: CONTRACT_A,
      wasmHash: HASH_1,
      wasmHashCheckedAt: prevCheckedAt,
    },
  ]);

  const mockRpc: SorobanRpcLike = {
    getTransaction: noTransactions,
    getLedgerEntries: async () => ({
      latestLedger: 1050,
      entries: [makeWasmEntry(CONTRACT_A, HASH_1)],
    }),
  };

  const now = new Date('2026-09-26T12:00:00Z');
  const result = await runExecutableRefreshWorker(mockRpc, CONFIG, store, now);

  assert.equal(result.contractsChecked, 1);
  assert.equal(result.wasmChanged, 0);
  assert.equal(result.missingEntries, 0);

  const updated = contracts.get('c1')!;
  assert.equal(updated.wasmHash, HASH_1);
  assert.equal(updated.wasmHashCheckedAt?.toISOString(), now.toISOString());
  assert.equal(versions.length, 0);
});

test('a changed hash updates the row and adds exactly one version row', async () => {
  const prevCheckedAt = new Date('2026-09-26T00:00:00Z');
  const { store, contracts, versions } = createMemoryStore([
    {
      id: 'c1',
      address: CONTRACT_A,
      wasmHash: HASH_1,
      wasmHashCheckedAt: prevCheckedAt,
    },
  ]);

  const mockRpc: SorobanRpcLike = {
    getTransaction: noTransactions,
    getLedgerEntries: async () => ({
      latestLedger: 2000,
      entries: [makeWasmEntry(CONTRACT_A, HASH_2)],
    }),
  };

  const now = new Date('2026-09-26T12:00:00Z');
  const result = await runExecutableRefreshWorker(mockRpc, CONFIG, store, now);

  assert.equal(result.contractsChecked, 1);
  assert.equal(result.wasmChanged, 1);
  assert.equal(result.missingEntries, 0);

  const updated = contracts.get('c1')!;
  assert.equal(updated.wasmHash, HASH_2);
  assert.equal(updated.wasmHashCheckedAt?.toISOString(), now.toISOString());

  assert.equal(versions.length, 1);
  assert.equal(versions[0]!.contractId, 'c1');
  assert.equal(versions[0]!.wasmHash, HASH_2);
  assert.equal(versions[0]!.observedLedger, 2000);
});

test('a missing entry changes nothing except wasmHashCheckedAt', async () => {
  const prevCheckedAt = new Date('2026-09-26T00:00:00Z');
  const { store, contracts, versions } = createMemoryStore([
    {
      id: 'c1',
      address: CONTRACT_A,
      wasmHash: HASH_1,
      wasmHashCheckedAt: prevCheckedAt,
    },
  ]);

  const mockRpc: SorobanRpcLike = {
    getTransaction: noTransactions,
    getLedgerEntries: async () => ({
      latestLedger: 2500,
      entries: [], // missing entry
    }),
  };

  const now = new Date('2026-09-26T12:00:00Z');
  const result = await runExecutableRefreshWorker(mockRpc, CONFIG, store, now);

  assert.equal(result.contractsChecked, 1);
  assert.equal(result.wasmChanged, 0);
  assert.equal(result.missingEntries, 1);

  const updated = contracts.get('c1')!;
  assert.equal(updated.wasmHash, HASH_1); // preserved
  assert.equal(updated.wasmHashCheckedAt?.toISOString(), now.toISOString());
  assert.equal(versions.length, 0);
});

test('more than 100 contracts are split into multiple calls', async () => {
  const contractList: ExecutableRefreshContract[] = [];
  for (let i = 0; i < 150; i++) {
    // Generate valid C... addresses for test using CONTRACT_A as base
    contractList.push({
      id: `c-${i}`,
      address: CONTRACT_A,
      wasmHash: null,
      wasmHashCheckedAt: null,
    });
  }

  const { store } = createMemoryStore(contractList);

  let callsCount = 0;
  const batchSizes: number[] = [];

  const mockRpc: SorobanRpcLike = {
    getTransaction: noTransactions,
    getLedgerEntries: async (...keys) => {
      callsCount++;
      batchSizes.push(keys.length);
      return {
        latestLedger: 3000,
        entries: [],
      };
    },
  };

  const now = new Date('2026-09-26T12:00:00Z');
  const result = await runExecutableRefreshWorker(mockRpc, CONFIG, store, now);

  assert.equal(result.contractsChecked, 150);
  assert.equal(callsCount, 2);
  assert.deepEqual(batchSizes, [100, 50]);
});

test('a contract upgraded twice ends with 3 version rows and never duplicates one, including rollback', async () => {
  const { store, contracts, versions } = createMemoryStore([
    {
      id: 'c1',
      address: CONTRACT_A,
      wasmHash: null,
      wasmHashCheckedAt: null,
    },
  ]);

  // Initial detection: HASH_1
  let currentHash = HASH_1;
  let ledger = 1000;
  const mockRpc: SorobanRpcLike = {
    getTransaction: noTransactions,
    getLedgerEntries: async () => ({
      latestLedger: ledger,
      entries: [makeWasmEntry(CONTRACT_A, currentHash)],
    }),
  };

  let t = new Date('2026-09-26T01:00:00Z');
  await runExecutableRefreshWorker(mockRpc, CONFIG, store, t);
  assert.equal(contracts.get('c1')!.wasmHash, HASH_1);
  assert.equal(versions.length, 1);
  assert.equal(versions[0]!.wasmHash, HASH_1);

  // Upgrade 1: HASH_2
  currentHash = HASH_2;
  ledger = 2000;
  t = new Date('2026-09-26T08:00:00Z'); // 7h later (> 6h)
  await runExecutableRefreshWorker(mockRpc, CONFIG, store, t);
  assert.equal(contracts.get('c1')!.wasmHash, HASH_2);
  assert.equal(versions.length, 2);
  assert.equal(versions[1]!.wasmHash, HASH_2);

  // Upgrade 2: HASH_3
  currentHash = HASH_3;
  ledger = 3000;
  t = new Date('2026-09-26T15:00:00Z'); // 7h later
  await runExecutableRefreshWorker(mockRpc, CONFIG, store, t);
  assert.equal(contracts.get('c1')!.wasmHash, HASH_3);
  assert.equal(versions.length, 3);
  assert.equal(versions[2]!.wasmHash, HASH_3);

  // Rollback to HASH_1: updates current hash, but upsert prevents adding duplicate version row
  currentHash = HASH_1;
  ledger = 4000;
  t = new Date('2026-09-26T22:00:00Z'); // 7h later
  await runExecutableRefreshWorker(mockRpc, CONFIG, store, t);
  assert.equal(contracts.get('c1')!.wasmHash, HASH_1);
  assert.equal(versions.length, 3); // Still 3 unique versions!
});

test('a failing write for one contract does not stop the rest of the batch', async () => {
  const { store, contracts, versions } = createMemoryStore([
    { id: 'c1', address: CONTRACT_A, wasmHash: null, wasmHashCheckedAt: null },
    { id: 'c2', address: CONTRACT_B, wasmHash: null, wasmHashCheckedAt: null },
  ]);
  const realUpdate = store.contract.update;
  store.contract.update = async (args) => {
    if (args.where.id === 'c1') throw new Error('db down for c1');
    return realUpdate(args);
  };

  const mockRpc: SorobanRpcLike = {
    getTransaction: noTransactions,
    getLedgerEntries: async () => ({
      latestLedger: 1000,
      entries: [makeWasmEntry(CONTRACT_A, HASH_1), makeWasmEntry(CONTRACT_B, HASH_2)],
    }),
  };

  const now = new Date('2026-09-26T12:00:00Z');
  const result = await runExecutableRefreshWorker(mockRpc, CONFIG, store, now);

  assert.equal(result.wasmChanged, 1, 'only the healthy contract counts as changed');
  assert.equal(contracts.get('c2')!.wasmHash, HASH_2);
  assert.equal(contracts.get('c1')!.wasmHash, null, 'c1 stays due for the next tick');
  assert.equal(contracts.get('c1')!.wasmHashCheckedAt, null);
  assert.ok(versions.some((v) => v.contractId === 'c2' && v.wasmHash === HASH_2));
});

test('the version row is written before the Contract row, so a failed update is retried, not lost', async () => {
  const { store, contracts, versions } = createMemoryStore([
    { id: 'c1', address: CONTRACT_A, wasmHash: HASH_1, wasmHashCheckedAt: null },
  ]);
  const realUpdate = store.contract.update;
  let failNext = true;
  store.contract.update = async (args) => {
    if (failNext) {
      failNext = false;
      throw new Error('transient');
    }
    return realUpdate(args);
  };

  const mockRpc: SorobanRpcLike = {
    getTransaction: noTransactions,
    getLedgerEntries: async () => ({
      latestLedger: 2000,
      entries: [makeWasmEntry(CONTRACT_A, HASH_2)],
    }),
  };

  await runExecutableRefreshWorker(mockRpc, CONFIG, store, new Date('2026-09-26T12:00:00Z'));
  assert.equal(contracts.get('c1')!.wasmHash, HASH_1, 'Contract row not yet updated');
  assert.equal(versions.length, 1, 'version already recorded');

  await runExecutableRefreshWorker(mockRpc, CONFIG, store, new Date('2026-09-26T12:01:00Z'));
  assert.equal(contracts.get('c1')!.wasmHash, HASH_2, 'retry completes the update');
  assert.equal(versions.length, 1, 'no duplicate version row');
});

// ── Upgrade attribution (#1233) ──────────────────────────────────────────────

const UPGRADER = 'GCWEY5SG6LEGTI6MJ7BTS5FF22DDBZN3E6BS4AFFB44BNOAE4A5V4PWE';
const OTHER_SENDER = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';
const INSTANCE_KEY_A = new Contract(CONTRACT_A).getFootprint().toXDR('base64');
const LAST_CHECK = new Date('2026-09-26T06:00:00Z');
const NOW = new Date('2026-09-26T12:00:00Z');

function instanceEntry(address: string, wasmHash: string): xdr.LedgerEntry {
  return new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 1,
    data: makeWasmEntry(address, wasmHash).val,
    ext: new xdr.LedgerEntryExt(0),
  });
}

/**
 * Result meta for a transaction that wrote the instance entry: `before` is the
 * executable it found (null: it created the entry), `after` the one it left.
 */
function instanceWriteMeta(
  address: string,
  before: string | null,
  after: string,
  version: 3 | 4 = 4,
): xdr.TransactionMeta {
  const changes = before
    ? [
        xdr.LedgerEntryChange.ledgerEntryState(instanceEntry(address, before)),
        xdr.LedgerEntryChange.ledgerEntryUpdated(instanceEntry(address, after)),
      ]
    : [xdr.LedgerEntryChange.ledgerEntryCreated(instanceEntry(address, after))];
  if (version === 3) {
    return new xdr.TransactionMeta(
      3,
      new xdr.TransactionMetaV3({
        ext: new xdr.ExtensionPoint(0),
        txChangesBefore: [],
        operations: [new xdr.OperationMeta({ changes })],
        txChangesAfter: [],
        sorobanMeta: null,
      }),
    );
  }
  return new xdr.TransactionMeta(
    4,
    new xdr.TransactionMetaV4({
      ext: new xdr.ExtensionPoint(0),
      txChangesBefore: [],
      operations: [
        new xdr.OperationMetaV2({ ext: new xdr.ExtensionPoint(0), changes, events: [] }),
      ],
      txChangesAfter: [],
      sorobanMeta: null,
      events: [],
      diagnosticEvents: [],
    }),
  );
}

function invocation(
  txHash: string,
  ledger: number,
  overrides: Partial<InvocationRecord> = {},
): InvocationRecord {
  return {
    contractId: 'c1',
    txHash,
    ledger,
    createdAt: new Date(LAST_CHECK.getTime() + ledger * 1000),
    sourceAccount: UPGRADER,
    successful: true,
    changed: [INSTANCE_KEY_A],
    ...overrides,
  };
}

/** An RPC whose instance entry now holds HASH_2; `transactions` answers getTransaction. */
function upgradedRpc(transactions: Record<string, xdr.TransactionMeta | Error | 'NOT_FOUND'>) {
  const fetched: string[] = [];
  const mockRpc: SorobanRpcLike = {
    getLedgerEntries: async () => ({
      latestLedger: 5000,
      entries: [makeWasmEntry(CONTRACT_A, HASH_2)],
    }),
    getTransaction: async (hash: string) => {
      fetched.push(hash);
      const answer = transactions[hash];
      if (answer instanceof Error) throw answer;
      if (answer === 'NOT_FOUND' || answer === undefined) {
        return { status: rpc.Api.GetTransactionStatus.NOT_FOUND } as rpc.Api.GetTransactionResponse;
      }
      return {
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        resultMetaXdr: answer,
      } as unknown as rpc.Api.GetTransactionResponse;
    },
  };
  return { mockRpc, fetched };
}

const CHECKED_CONTRACT: ExecutableRefreshContract = {
  id: 'c1',
  address: CONTRACT_A,
  wasmHash: HASH_1,
  wasmHashCheckedAt: LAST_CHECK,
  executableType: 'wasm',
};

test('a candidate whose meta confirms the new hash is attributed', async () => {
  const { store, contracts, versions, invocationQueries } = createMemoryStore(
    [{ ...CHECKED_CONTRACT }],
    [invocation('upgrade-tx', 2000)],
  );
  const { mockRpc, fetched } = upgradedRpc({
    'upgrade-tx': instanceWriteMeta(CONTRACT_A, HASH_1, HASH_2),
  });

  const result = await runExecutableRefreshWorker(mockRpc, CONFIG, store, NOW);

  assert.equal(result.wasmChanged, 1);
  assert.equal(contracts.get('c1')!.wasmHash, HASH_2);
  assert.deepEqual(fetched, ['upgrade-tx']);
  assert.deepEqual(versions, [
    {
      id: 'v-1',
      contractId: 'c1',
      wasmHash: HASH_2,
      observedLedger: 5000,
      upgradeTxHash: 'upgrade-tx',
      upgradeLedger: 2000,
      upgradedBy: UPGRADER,
      attribution: 'invocation',
    },
  ]);
  // Only this contract's successful writes to its instance entry since the last check.
  assert.deepEqual(invocationQueries[0]!.where, {
    contractId: 'c1',
    successful: true,
    createdAt: { gt: LAST_CHECK },
    changed: { array_contains: [INSTANCE_KEY_A] },
  });
  assert.equal(invocationQueries[0]!.take, MAX_UPGRADE_CANDIDATES);
});

test('an instance-storage-only write (the meta shows the old executable) is not attributed', async () => {
  const { store, contracts, versions } = createMemoryStore(
    [{ ...CHECKED_CONTRACT }],
    [invocation('storage-write', 2000)],
  );
  const { mockRpc, fetched } = upgradedRpc({
    'storage-write': instanceWriteMeta(CONTRACT_A, HASH_1, HASH_1),
  });

  await runExecutableRefreshWorker(mockRpc, CONFIG, store, NOW);

  assert.deepEqual(fetched, ['storage-write'], 'the candidate was checked');
  assert.equal(contracts.get('c1')!.wasmHash, HASH_2);
  assert.deepEqual(versions, [
    { id: 'v-1', contractId: 'c1', wasmHash: HASH_2, observedLedger: 5000 },
  ]);
});

test('a storage write after the upgrade is skipped: before and after both hold the new hash', async () => {
  // Reading only the executable after the transaction would credit the newer
  // storage write, which left HASH_2 in place but did not put it there.
  const { store, versions } = createMemoryStore(
    [{ ...CHECKED_CONTRACT }],
    [
      invocation('upgrade-tx', 2000),
      invocation('later-write', 2100, { sourceAccount: OTHER_SENDER }),
    ],
  );
  const { mockRpc, fetched } = upgradedRpc({
    'later-write': instanceWriteMeta(CONTRACT_A, HASH_2, HASH_2),
    'upgrade-tx': instanceWriteMeta(CONTRACT_A, HASH_1, HASH_2, 3),
  });

  await runExecutableRefreshWorker(mockRpc, CONFIG, store, NOW);

  assert.deepEqual(fetched, ['later-write', 'upgrade-tx'], 'newest first');
  assert.equal(versions[0]!.upgradeTxHash, 'upgrade-tx');
  assert.equal(versions[0]!.upgradedBy, UPGRADER);
});

test('no candidate leaves the fields null and still writes the version row', async () => {
  const { store, contracts, versions } = createMemoryStore(
    [{ ...CHECKED_CONTRACT }],
    [
      // None of these is a candidate: another key, before the last check, failed, another contract.
      invocation('other-key', 2000, { changed: ['AAAABgAAAAE='] }),
      invocation('too-old', 1900, { createdAt: new Date(LAST_CHECK.getTime() - 1000) }),
      invocation('failed', 2050, { successful: false }),
      invocation('elsewhere', 2060, { contractId: 'c2' }),
      invocation('no-meta', 2070, { changed: null }),
    ],
  );
  const { mockRpc, fetched } = upgradedRpc({});

  const result = await runExecutableRefreshWorker(mockRpc, CONFIG, store, NOW);

  assert.deepEqual(fetched, [], 'no transaction fetched');
  assert.equal(result.wasmChanged, 1);
  assert.equal(contracts.get('c1')!.wasmHash, HASH_2);
  assert.deepEqual(versions, [
    { id: 'v-1', contractId: 'c1', wasmHash: HASH_2, observedLedger: 5000 },
  ]);
});

test('an RPC failure during confirmation leaves the fields null and does not fail the contract', async () => {
  const { store, contracts, versions, updates } = createMemoryStore(
    [{ ...CHECKED_CONTRACT }],
    [invocation('upgrade-tx', 2000)],
  );
  const { mockRpc } = upgradedRpc({ 'upgrade-tx': new Error('rpc 503') });

  const result = await runExecutableRefreshWorker(mockRpc, CONFIG, store, NOW);

  assert.equal(result.wasmChanged, 1);
  assert.equal(contracts.get('c1')!.wasmHash, HASH_2);
  assert.equal(contracts.get('c1')!.wasmHashCheckedAt?.toISOString(), NOW.toISOString());
  assert.equal(updates.length, 1);
  assert.deepEqual(versions, [
    { id: 'v-1', contractId: 'c1', wasmHash: HASH_2, observedLedger: 5000 },
  ]);
});

test('a newer candidate that cannot be read stops the search instead of crediting an older one', async () => {
  const { store, versions } = createMemoryStore(
    [{ ...CHECKED_CONTRACT }],
    [invocation('upgrade-tx', 2000), invocation('expired', 2100)],
  );
  const { mockRpc, fetched } = upgradedRpc({
    expired: 'NOT_FOUND',
    'upgrade-tx': instanceWriteMeta(CONTRACT_A, HASH_1, HASH_2),
  });

  await runExecutableRefreshWorker(mockRpc, CONFIG, store, NOW);

  assert.deepEqual(fetched, ['expired']);
  assert.equal(versions[0]!.attribution, undefined);
});

test('a never-checked contract searches all of its captured writes', async () => {
  const { store } = createMemoryStore([], [invocation('upgrade-tx', 2000)]);
  const { mockRpc } = upgradedRpc({ 'upgrade-tx': instanceWriteMeta(CONTRACT_A, null, HASH_2) });
  const found = await attributeUpgrade(
    mockRpc,
    store,
    { ...CHECKED_CONTRACT, wasmHash: null, wasmHashCheckedAt: null },
    INSTANCE_KEY_A,
    HASH_2,
  );
  assert.deepEqual(found, {
    upgradeTxHash: 'upgrade-tx',
    upgradeLedger: 2000,
    upgradedBy: UPGRADER,
    attribution: 'invocation',
  });
});

test('instanceWasmChange reads before and after from v3 and v4 meta, and ignores other entries', () => {
  assert.deepEqual(
    instanceWasmChange(instanceWriteMeta(CONTRACT_A, HASH_1, HASH_2, 3), INSTANCE_KEY_A),
    {
      before: HASH_1,
      after: HASH_2,
    },
  );
  assert.deepEqual(
    instanceWasmChange(
      instanceWriteMeta(CONTRACT_A, HASH_1, HASH_3).toXDR('base64'),
      INSTANCE_KEY_A,
    ),
    { before: HASH_1, after: HASH_3 },
  );
  assert.deepEqual(
    instanceWasmChange(instanceWriteMeta(CONTRACT_A, null, HASH_2), INSTANCE_KEY_A),
    {
      before: null,
      after: HASH_2,
    },
  );
  const keyB = new Contract(CONTRACT_B).getFootprint().toXDR('base64');
  assert.equal(instanceWasmChange(instanceWriteMeta(CONTRACT_A, HASH_1, HASH_2), keyB), null);
  assert.equal(instanceWasmChange('not xdr', INSTANCE_KEY_A), null);
});
