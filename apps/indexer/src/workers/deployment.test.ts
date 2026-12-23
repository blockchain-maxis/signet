import { test } from 'node:test';
import assert from 'node:assert/strict';
import { xdr, StrKey, type Horizon } from '@stellar/stellar-sdk';
import {
  runDeploymentWorker,
  type DeploymentStore,
  type DeploymentWallet,
  type ContractCreate,
} from './deployment.ts';
import type { ContractExecutableInfo, ReadExecutable } from '../contract-executable.ts';
import {
  loadFixture,
  loadFixtureEnvelope,
  replayHorizon,
  type HorizonOperationsPage,
  type HorizonTransactionResult,
} from '@signet/fixtures';
import { createHorizonServer } from '../stellar.ts';

const CONFIG = { network: 'testnet' } as Parameters<typeof runDeploymentWorker>[1];

const WALLET_A: DeploymentWallet = {
  id: 'w1',
  pubkey: 'GBNTPIH54YJW4SFUIF2L7PBARVQZVSRKVE72OKN5IZC2CXMAEQI3VWCA',
  deploymentCursor: null,
  deploymentBackfilledAt: null,
  deploymentWatermark: null,
  indexRequestedAt: null,
};

/** In-memory `DeploymentStore`. Wallets are mutable so tests can inspect the cursor/backfill writes. */
function memoryStore(wallets: DeploymentWallet[]): {
  store: DeploymentStore;
  contracts: Map<string, ContractCreate>;
  wasmVersions: Array<{ contractId: string; wasmHash: string; observedLedger: number }>;
} {
  const contracts = new Map<string, ContractCreate>();
  const wasmVersions: Array<{ contractId: string; wasmHash: string; observedLedger: number }> = [];
  const store: DeploymentStore = {
    wallet: {
      findMany: async () => wallets,
      update: async ({ where, data }) => {
        const w = wallets.find((x) => x.id === where.id);
        if (!w) throw new Error(`no wallet ${where.id}`);
        if ('deploymentCursor' in data) w.deploymentCursor = data.deploymentCursor ?? null;
        if (data.deploymentBackfilledAt) w.deploymentBackfilledAt = data.deploymentBackfilledAt;
        if ('deploymentWatermark' in data) w.deploymentWatermark = data.deploymentWatermark ?? null;
        if ('indexRequestedAt' in data) w.indexRequestedAt = data.indexRequestedAt ?? null;
      },
    },
    contract: {
      findFirst: async ({ where }) => {
        if ('deployTxHash' in where) {
          const found = [...contracts.values()].find((c) => c.deployTxHash === where.deployTxHash);
          return found ? { id: found.address } : null;
        }
        const found = contracts.get(where.address);
        return found ? { id: found.address } : null;
      },
      upsert: async ({ create }) => {
        if (!contracts.has(create.address)) contracts.set(create.address, create);
        return { id: create.address };
      },
    },
    contractWasmVersion: {
      upsert: async ({ create }) => {
        if (
          !wasmVersions.some(
            (v) => v.contractId === create.contractId && v.wasmHash === create.wasmHash,
          )
        ) {
          wasmVersions.push(create);
        }
      },
    },
  };
  return { store, contracts, wasmVersions };
}

function paymentOp(txHash: string, pagingToken: string) {
  return { type: 'payment', transaction_hash: txHash, paging_token: pagingToken };
}

/**
 * A paginated Horizon stub for one wallet's `.operations()` call chain.
 * `pages` is oldest-last (Horizon's own newest-first order); each element is
 * one page's records. Tracks the cursor value `.cursor()` was called with (or
 * "none") and how many pages were actually fetched.
 */
function horizonPages(pages: unknown[][]) {
  const calls = {
    cursorUsed: undefined as string | undefined,
    orderUsed: undefined as string | undefined,
    pagesFetched: 0,
  };

  function pageAt(i: number): unknown {
    calls.pagesFetched++;
    return {
      records: pages[i] ?? [],
      next: async () => pageAt(i + 1),
    };
  }

  const horizon = {
    operations: () => ({
      forAccount: () => ({
        order: (o: string) => ({
          limit: () => ({
            cursor: (c: string) => {
              calls.cursorUsed = c;
              calls.orderUsed = o;
              return { call: async () => pageAt(0) };
            },
            call: async () => {
              calls.orderUsed = o;
              return pageAt(0);
            },
          }),
        }),
      }),
    }),
    transactions: () => ({ transaction: () => ({ call: async () => ({}) }) }),
  } as unknown as Horizon.Server;

  return { horizon, calls };
}

test('a fresh wallet with a small backlog fully backfills in one tick', async () => {
  const wallets = [{ ...WALLET_A }];
  const { store } = memoryStore(wallets);
  const { horizon, calls } = horizonPages([
    [paymentOp('h3', 'tok-3'), paymentOp('h2', 'tok-2')],
    [paymentOp('h1', 'tok-1')],
  ]);

  await runDeploymentWorker(horizon, CONFIG, store);

  assert.equal(
    calls.cursorUsed,
    undefined,
    'the first backfill tick uses no cursor — starts at the newest op',
  );
  // 2 data pages + the empty page that signals exhaustion.
  assert.equal(calls.pagesFetched, 3);
  assert.ok(
    wallets[0]!.deploymentBackfilledAt,
    'backfill is marked complete once Horizon returns empty',
  );
  assert.equal(wallets[0]!.deploymentCursor, 'tok-1', 'the cursor lands on the oldest op reached');
});

test('a wallet with more history than one tick allows partially backfills and resumes next tick', async () => {
  const wallets = [{ ...WALLET_A }];
  const { store } = memoryStore(wallets);

  // 15 pages of 2 ops each — more than MAX_PAGES_PER_TICK (10) allows in one tick.
  const pages = Array.from({ length: 15 }, (_, i) => [
    paymentOp(`h${i}a`, `tok-${i}a`),
    paymentOp(`h${i}b`, `tok-${i}b`),
  ]);
  const { horizon: firstHorizon, calls: firstCalls } = horizonPages(pages);

  await runDeploymentWorker(firstHorizon, CONFIG, store);

  assert.equal(
    firstCalls.pagesFetched,
    10,
    'no more than MAX_PAGES_PER_TICK pages are read in one tick',
  );
  assert.equal(wallets[0]!.deploymentBackfilledAt, null, 'backfill is not yet complete');
  const cursorAfterTick1 = wallets[0]!.deploymentCursor;
  assert.equal(cursorAfterTick1, 'tok-9b', 'the cursor lands on the oldest op read this tick');

  // Second tick: resumes from the saved cursor, not from the top.
  const { horizon: secondHorizon, calls: secondCalls } = horizonPages(pages.slice(10));
  await runDeploymentWorker(secondHorizon, CONFIG, store);

  assert.equal(
    secondCalls.cursorUsed,
    cursorAfterTick1,
    'the second tick resumes exactly where the first left off',
  );
  assert.ok(
    wallets[0]!.deploymentBackfilledAt,
    'backfill completes on the tick that exhausts the history',
  );
});

test('an already-backfilled wallet uses the quick-check path, not pagination', async () => {
  const wallets: DeploymentWallet[] = [
    { ...WALLET_A, deploymentCursor: 'tok-old', deploymentBackfilledAt: new Date('2026-01-01') },
  ];
  const { store } = memoryStore(wallets);

  let calledCursor = false;
  let calls = 0;
  const horizon = {
    operations: () => ({
      forAccount: () => ({
        order: () => ({
          limit: () => ({
            cursor: () => {
              calledCursor = true;
              return { call: async () => ({ records: [] }) };
            },
            call: async () => {
              calls++;
              return { records: [paymentOp('h1', 'tok-1')] };
            },
          }),
        }),
      }),
    }),
    transactions: () => ({ transaction: () => ({ call: async () => ({}) }) }),
  } as unknown as Horizon.Server;

  await runDeploymentWorker(horizon, CONFIG, store);

  assert.equal(calledCursor, false, 'quick-check never resumes from a cursor');
  assert.equal(calls, 1, 'quick-check is a single bounded call, not a paginated walk');
  assert.equal(
    wallets[0]!.deploymentCursor,
    'tok-old',
    'quick-check does not touch the cursor once backfill is already complete',
  );
});

// ─── Contract detection, through the real extraction path ──────────────────

function contractCreationMetaXdr(contractAddress: string): string {
  const contractId = StrKey.decodeContract(contractAddress);
  const scAddress = xdr.ScAddress.scAddressTypeContract(
    contractId as unknown as Parameters<typeof xdr.ScAddress.scAddressTypeContract>[0],
  );
  const returnValue = xdr.ScVal.scvAddress(scAddress);
  const sorobanMeta = new xdr.SorobanTransactionMeta({
    ext: new xdr.SorobanTransactionMetaExt(0),
    events: [],
    returnValue,
    diagnosticEvents: [],
  });
  const v3 = new xdr.TransactionMetaV3({
    ext: new xdr.ExtensionPoint(0),
    txChangesBefore: [],
    operations: [],
    txChangesAfter: [],
    sorobanMeta,
  });
  return new xdr.TransactionMeta(3, v3).toXDR('base64');
}

function contractCreationMetaV4Xdr(contractAddress: string): string {
  const contractId = StrKey.decodeContract(contractAddress);
  const scAddress = xdr.ScAddress.scAddressTypeContract(
    contractId as unknown as Parameters<typeof xdr.ScAddress.scAddressTypeContract>[0],
  );
  const returnValue = xdr.ScVal.scvAddress(scAddress);
  const sorobanMeta = new xdr.SorobanTransactionMetaV2({
    ext: new xdr.SorobanTransactionMetaExt(0),
    returnValue,
  });
  const v4 = new xdr.TransactionMetaV4({
    ext: new xdr.ExtensionPoint(0),
    txChangesBefore: [],
    operations: [],
    txChangesAfter: [],
    sorobanMeta,
    events: [],
    diagnosticEvents: [],
  });
  return new xdr.TransactionMeta(4, v4).toXDR('base64');
}

const CONTRACT_ONE = 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526';

function createContractOp(txHash: string, pagingToken: string, fn = 'HostFunctionTypeHostFunctionTypeCreateContract') {
  return {
    type: 'invoke_host_function',
    function: fn,
    transaction_hash: txHash,
    paging_token: pagingToken,
  };
}

test('a create-contract op is detected and recorded during backfill (v3 meta)', async () => {
  const wallets = [{ ...WALLET_A }];
  const { store, contracts } = memoryStore(wallets);
  const { horizon } = horizonPages([[createContractOp('hash-a', 'tok-1')]]);
  horizon.transactions = (() => ({
    transaction: () => ({
      call: async () => ({
        result_meta_xdr: contractCreationMetaXdr(CONTRACT_ONE),
        ledger_attr: 2,
        created_at: '2026-01-01T00:00:00Z',
      }),
    }),
  })) as unknown as Horizon.Server['transactions'];

  const result = await runDeploymentWorker(horizon, CONFIG, store);

  assert.equal(result.contractsFound, 1);
  assert.equal(contracts.get(CONTRACT_ONE)?.walletId, WALLET_A.id);
});

test('an operation with HostFunctionTypeHostFunctionTypeCreateContractV2 creates a Contract row', async () => {
  const wallets = [{ ...WALLET_A }];
  const { store, contracts } = memoryStore(wallets);
  const { horizon } = horizonPages([[createContractOp('hash-v2', 'tok-1', 'HostFunctionTypeHostFunctionTypeCreateContractV2')]]);
  horizon.transactions = (() => ({
    transaction: () => ({
      call: async () => ({
        result_meta_xdr: contractCreationMetaV4Xdr(CONTRACT_ONE),
        ledger_attr: 2,
        created_at: '2026-01-01T00:00:00Z',
      }),
    }),
  })) as unknown as Horizon.Server['transactions'];

  const result = await runDeploymentWorker(horizon, CONFIG, store);

  assert.equal(result.contractsFound, 1);
  assert.equal(contracts.get(CONTRACT_ONE)?.walletId, WALLET_A.id);
});

test('an operation with HostFunctionTypeHostFunctionTypeUploadContractWasm does not create a Contract row', async () => {
  const wallets = [{ ...WALLET_A }];
  const { store, contracts } = memoryStore(wallets);
  const { horizon } = horizonPages([[createContractOp('hash-wasm', 'tok-1', 'HostFunctionTypeHostFunctionTypeUploadContractWasm')]]);
  horizon.transactions = (() => ({
    transaction: () => ({
      call: async () => ({
        result_meta_xdr: contractCreationMetaV4Xdr(CONTRACT_ONE),
        ledger_attr: 2,
        created_at: '2026-01-01T00:00:00Z',
      }),
    }),
  })) as unknown as Horizon.Server['transactions'];

  const result = await runDeploymentWorker(horizon, CONFIG, store);

  assert.equal(result.contractsFound, 0);
  assert.equal(contracts.size, 0);
});

test('a create-contract op is detected and recorded during backfill (v4 meta)', async () => {
  const wallets = [{ ...WALLET_A }];
  const { store, contracts } = memoryStore(wallets);
  const { horizon } = horizonPages([[createContractOp('hash-v4', 'tok-1')]]);
  horizon.transactions = (() => ({
    transaction: () => ({
      call: async () => ({
        result_meta_xdr: contractCreationMetaV4Xdr(CONTRACT_ONE),
        ledger_attr: 2,
        created_at: '2026-01-01T00:00:00Z',
      }),
    }),
  })) as unknown as Horizon.Server['transactions'];

  const result = await runDeploymentWorker(horizon, CONFIG, store);

  assert.equal(result.contractsFound, 1);
  assert.equal(contracts.get(CONTRACT_ONE)?.walletId, WALLET_A.id);
});

// ── executable recorded at discovery (#415) ──────────────────────────────

/** The Identity Registry's real testnet executable hash, from the #413 fixtures. */
const REGISTRY_WASM_HASH = '936996c74b7d383c56ec174857b15927cdd29478c6909da332b4dec8b67335fe';

/** Stub `readExecutable` for one of the three outcomes the worker can get from RPC. */
function executableReader(result: ContractExecutableInfo | null | Error): {
  readExecutable: ReadExecutable;
  seen: string[];
} {
  const seen: string[] = [];
  return {
    seen,
    readExecutable: async (address: string) => {
      seen.push(address);
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

test('a WASM executable is stored with its hash and opens the version history with the deploy transaction and the deployer', async () => {
  const wallets = [{ ...WALLET_A }];
  const { store, contracts, wasmVersions } = memoryStore(wallets);
  const { horizon } = horizonPages([[createContractOp('hash-wasm', 'tok-1')]]);
  horizon.transactions = (() => ({
    transaction: () => ({
      call: async () => ({
        result_meta_xdr: contractCreationMetaXdr(CONTRACT_ONE),
        ledger_attr: 4887004,
        created_at: '2026-01-01T00:00:00Z',
      }),
    }),
  })) as unknown as Horizon.Server['transactions'];
  const { readExecutable, seen } = executableReader({
    type: 'wasm',
    wasmHash: REGISTRY_WASM_HASH,
  });

  const result = await runDeploymentWorker(horizon, CONFIG, store, readExecutable);

  assert.deepEqual(seen, [CONTRACT_ONE], 'the address read from the meta is what gets looked up');
  const created = contracts.get(CONTRACT_ONE)!;
  assert.equal(created.wasmHash, REGISTRY_WASM_HASH);
  assert.equal(created.executableType, 'wasm');
  assert.ok(created.wasmHashCheckedAt, 'a successful read is stamped as checked');
  assert.deepEqual(wasmVersions, [
    {
      contractId: CONTRACT_ONE,
      wasmHash: REGISTRY_WASM_HASH,
      observedLedger: 4887004,
      upgradeTxHash: 'hash-wasm',
      upgradeLedger: 4887004,
      upgradedBy: WALLET_A.pubkey,
      attribution: 'deploy',
    },
  ]);
  // The same transaction and account the Contract row records.
  assert.equal(wasmVersions[0]!.upgradeTxHash, created.deployTxHash);
  assert.equal(wasmVersions[0]!.upgradedBy, created.deployerPubkey);
  assert.equal(result.contractsFound, 1);
});

test('a Stellar Asset Contract executable is stored typed, with no hash', async () => {
  const wallets = [{ ...WALLET_A }];
  const { store, contracts, wasmVersions } = memoryStore(wallets);
  const { horizon } = horizonPages([[createContractOp('hash-sac', 'tok-1')]]);
  horizon.transactions = (() => ({
    transaction: () => ({
      call: async () => ({
        result_meta_xdr: contractCreationMetaXdr(CONTRACT_ONE),
        ledger_attr: 2,
        created_at: '2026-01-01T00:00:00Z',
      }),
    }),
  })) as unknown as Horizon.Server['transactions'];

  await runDeploymentWorker(
    horizon,
    CONFIG,
    store,
    executableReader({ type: 'stellar_asset' }).readExecutable,
  );

  const created = contracts.get(CONTRACT_ONE)!;
  assert.equal(created.executableType, 'stellar_asset');
  assert.equal(created.wasmHash, null, 'a SAC has no WASM to record');
  assert.ok(created.wasmHashCheckedAt, 'the read still succeeded, so it is stamped');
  assert.deepEqual(wasmVersions, [], 'no version row without a hash');
});

test('an RPC failure still records the contract, with a null hash for #416 to backfill', async () => {
  const wallets = [{ ...WALLET_A }];
  const { store, contracts, wasmVersions } = memoryStore(wallets);
  const { horizon } = horizonPages([[createContractOp('hash-rpc-down', 'tok-1')]]);
  horizon.transactions = (() => ({
    transaction: () => ({
      call: async () => ({
        result_meta_xdr: contractCreationMetaXdr(CONTRACT_ONE),
        ledger_attr: 2,
        created_at: '2026-01-01T00:00:00Z',
      }),
    }),
  })) as unknown as Horizon.Server['transactions'];

  const result = await runDeploymentWorker(
    horizon,
    CONFIG,
    store,
    executableReader(new Error('rpc exploded (status=500)')).readExecutable,
  );

  const created = contracts.get(CONTRACT_ONE)!;
  assert.equal(created.wasmHash, null);
  assert.equal(created.executableType, null);
  assert.equal(
    created.wasmHashCheckedAt,
    null,
    'unchecked, so the refresh worker treats it as due immediately',
  );
  assert.deepEqual(wasmVersions, []);
  assert.equal(
    result.contractsFound,
    1,
    'a discovered contract is never dropped because RPC was unavailable',
  );
});

test('an archived instance (executable read returns null) still records the contract', async () => {
  const wallets = [{ ...WALLET_A }];
  const { store, contracts } = memoryStore(wallets);
  const { horizon } = horizonPages([[createContractOp('hash-archived', 'tok-1')]]);
  horizon.transactions = (() => ({
    transaction: () => ({
      call: async () => ({
        result_meta_xdr: contractCreationMetaXdr(CONTRACT_ONE),
        ledger_attr: 2,
        created_at: '2026-01-01T00:00:00Z',
      }),
    }),
  })) as unknown as Horizon.Server['transactions'];

  await runDeploymentWorker(horizon, CONFIG, store, executableReader(null).readExecutable);

  const created = contracts.get(CONTRACT_ONE)!;
  assert.equal(created.wasmHash, null);
  assert.equal(created.executableType, null);
  assert.equal(created.wasmHashCheckedAt, null);
});

test('a wallet scanned without a reader records the contract with a null hash', async () => {
  const wallets = [{ ...WALLET_A }];
  const { store, contracts } = memoryStore(wallets);
  const { horizon } = horizonPages([[createContractOp('hash-no-reader', 'tok-1')]]);
  horizon.transactions = (() => ({
    transaction: () => ({
      call: async () => ({
        result_meta_xdr: contractCreationMetaXdr(CONTRACT_ONE),
        ledger_attr: 2,
        created_at: '2026-01-01T00:00:00Z',
      }),
    }),
  })) as unknown as Horizon.Server['transactions'];

  await runDeploymentWorker(horizon, CONFIG, store);

  assert.equal(contracts.get(CONTRACT_ONE)?.wasmHash, null);
});

test('an undecodable create-contract meta increments counter and creates no Contract row', async () => {
  const wallets = [{ ...WALLET_A }];
  const { store, contracts } = memoryStore(wallets);
  const { horizon } = horizonPages([[createContractOp('hash-undecodable', 'tok-1')]]);
  horizon.transactions = (() => ({
    transaction: () => ({
      call: async () => ({
        result_meta_xdr: 'garbage-base64-undecodable',
        ledger_attr: 2,
        created_at: '2026-01-01T00:00:00Z',
      }),
    }),
  })) as unknown as Horizon.Server['transactions'];

  const result = await runDeploymentWorker(horizon, CONFIG, store);

  assert.equal(result.contractsFound, 0);
  assert.equal(contracts.size, 0);
});

test('a Horizon failure on one wallet does not abort the others', async () => {
  const walletB: DeploymentWallet = {
    ...WALLET_A,
    id: 'w2',
    pubkey: 'GBG6TF65YTASL6EDHCZSPRZC3V5XVKR4PNXSGC2LSFR22JL26SZM6L2R',
  };
  const wallets = [{ ...WALLET_A }, walletB];
  const { store } = memoryStore(wallets);

  let call = 0;
  const scannedPubkeys: string[] = [];
  const horizon = {
    operations: () => ({
      forAccount: (pubkey: string) => {
        scannedPubkeys.push(pubkey);
        return {
          order: () => ({
            limit: () => ({
              cursor: () => ({
                call: async () => {
                  throw new Error('should not be reached — first backfill tick uses no cursor');
                },
              }),
              call: async () => {
                if (call++ === 0) throw new Error('horizon exploded: status=400');
                return { records: [] };
              },
            }),
          }),
        };
      },
    }),
    transactions: () => ({ transaction: () => ({ call: async () => ({}) }) }),
  } as unknown as Horizon.Server;

  const result = await runDeploymentWorker(horizon, CONFIG, store);

  assert.equal(result.walletsScanned, 2);
  assert.deepEqual(scannedPubkeys, [WALLET_A.pubkey, walletB.pubkey]);
});

// ─── Cross-wallet dedup (#340) and mid-life pickup (#334) ────────────────────
//
// Ported onto this file's paginated fixtures when the backfill worker replaced
// the single 200-op scan those tests were written against. The properties are
// the worker's, not the old scan's, so they have to survive the rewrite.

const CONTRACT_TWO = 'CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ';

/** A Horizon stub serving per-wallet pages, and a per-tx-hash contract meta. */
function horizonFor(
  recordsFor: (pubkey: string) => unknown[],
  metaFor: (txHash: string) => string,
) {
  const scannedPubkeys: string[] = [];
  const fetchedTxHashes: string[] = [];
  const horizon = {
    operations: () => ({
      forAccount: (pubkey: string) => {
        scannedPubkeys.push(pubkey);
        const page = (records: unknown[]): unknown => ({
          records,
          next: async () => page([]),
        });
        return {
          order: () => ({
            limit: () => ({
              cursor: () => ({ call: async () => page([]) }),
              call: async () => page(recordsFor(pubkey)),
            }),
          }),
        };
      },
    }),
    transactions: () => ({
      transaction: (txHash: string) => {
        fetchedTxHashes.push(txHash);
        return {
          call: async () => ({
            result_meta_xdr: metaFor(txHash),
            ledger_attr: 2,
            created_at: '2026-01-01T00:00:00Z',
          }),
        };
      },
    }),
  } as unknown as Horizon.Server;
  return { horizon, scannedPubkeys, fetchedTxHashes };
}

test('the same contract reached from two wallets is recorded once, attributed to the first', async () => {
  const walletB: DeploymentWallet = {
    ...WALLET_A,
    id: 'w2',
    pubkey: 'GBG6TF65YTASL6EDHCZSPRZC3V5XVKR4PNXSGC2LSFR22JL26SZM6L2R',
  };
  const wallets = [{ ...WALLET_A }, walletB];
  const { store, contracts } = memoryStore(wallets);
  // Each wallet surfaces its own tx hash for the same deployed contract, so a
  // deployTxHash-only guard would not catch the second one.
  const { horizon } = horizonFor(
    (pubkey) => [createContractOp(pubkey === WALLET_A.pubkey ? 'hash-a' : 'hash-b', 'tok-1')],
    () => contractCreationMetaXdr(CONTRACT_ONE),
  );

  const result = await runDeploymentWorker(horizon, CONFIG, store);

  assert.equal(contracts.size, 1, 'the contract is recorded once, not once per wallet');
  assert.equal(
    contracts.get(CONTRACT_ONE)?.walletId,
    WALLET_A.id,
    'attributed to the first wallet',
  );
  assert.equal(result.contractsFound, 1, 'a re-discovery must not be counted as new');
});

test('two different contracts from two wallets are each recorded to their own wallet', async () => {
  const walletB: DeploymentWallet = {
    ...WALLET_A,
    id: 'w2',
    pubkey: 'GBG6TF65YTASL6EDHCZSPRZC3V5XVKR4PNXSGC2LSFR22JL26SZM6L2R',
  };
  const wallets = [{ ...WALLET_A }, walletB];
  const { store, contracts } = memoryStore(wallets);
  const { horizon } = horizonFor(
    (pubkey) => [createContractOp(pubkey === WALLET_A.pubkey ? 'hash-a' : 'hash-b', 'tok-1')],
    (txHash) => contractCreationMetaXdr(txHash === 'hash-a' ? CONTRACT_ONE : CONTRACT_TWO),
  );

  await runDeploymentWorker(horizon, CONFIG, store);

  assert.equal(contracts.get(CONTRACT_ONE)?.walletId, WALLET_A.id);
  assert.equal(contracts.get(CONTRACT_TWO)?.walletId, walletB.id);
});

test('an op whose deployTxHash is already recorded is skipped without fetching the transaction', async () => {
  const wallets = [{ ...WALLET_A }];
  const { store, contracts } = memoryStore(wallets);
  contracts.set(CONTRACT_ONE, {
    address: CONTRACT_ONE,
    walletId: WALLET_A.id,
    deployerPubkey: WALLET_A.pubkey,
    deployedAt: new Date(),
    deployTxHash: 'hash-a',
    network: 'testnet',
    wasmHash: null,
    executableType: null,
    wasmHashCheckedAt: null,
  });
  const { horizon, fetchedTxHashes } = horizonFor(
    () => [createContractOp('hash-a', 'tok-1')],
    () => contractCreationMetaXdr(CONTRACT_ONE),
  );

  await runDeploymentWorker(horizon, CONFIG, store);

  assert.deepEqual(
    fetchedTxHashes,
    [],
    'the cheap tx-hash guard runs before any transaction fetch',
  );
});

test('non-create-contract operations are ignored', async () => {
  const wallets = [{ ...WALLET_A }];
  const { store, contracts } = memoryStore(wallets);
  const { horizon, fetchedTxHashes } = horizonFor(
    () => [paymentOp('hash-a', 'tok-1')],
    () => contractCreationMetaXdr(CONTRACT_ONE),
  );

  const result = await runDeploymentWorker(horizon, CONFIG, store);

  assert.equal(result.contractsFound, 0);
  assert.equal(contracts.size, 0);
  assert.deepEqual(fetchedTxHashes, []);
});

test('a wallet linked between cycles is scanned on the next run, without a restart', async () => {
  const wallets: DeploymentWallet[] = [{ ...WALLET_A }];
  const { store } = memoryStore(wallets);
  const { horizon, scannedPubkeys } = horizonFor(
    () => [],
    () => contractCreationMetaXdr(CONTRACT_ONE),
  );

  const first = await runDeploymentWorker(horizon, CONFIG, store);
  assert.equal(first.walletsScanned, 1);

  // The store re-reads wallets every tick, so a row added since the last one
  // is picked up with no restart.
  wallets.push({
    ...WALLET_A,
    id: 'w2',
    pubkey: 'GBG6TF65YTASL6EDHCZSPRZC3V5XVKR4PNXSGC2LSFR22JL26SZM6L2R',
  });

  const second = await runDeploymentWorker(horizon, CONFIG, store);
  assert.equal(second.walletsScanned, 2, 'the newly linked wallet is included without a restart');
  assert.deepEqual(scannedPubkeys, [
    WALLET_A.pubkey,
    WALLET_A.pubkey,
    'GBG6TF65YTASL6EDHCZSPRZC3V5XVKR4PNXSGC2LSFR22JL26SZM6L2R',
  ]);
});

// ─── Index-request trigger (#281) ────────────────────────────────────────────

test('a pending index request is cleared once the wallet has been scanned', async () => {
  const wallets: DeploymentWallet[] = [{ ...WALLET_A, indexRequestedAt: new Date() }];
  const { store } = memoryStore(wallets);
  const { horizon } = horizonFor(
    () => [],
    () => contractCreationMetaXdr(CONTRACT_ONE),
  );

  await runDeploymentWorker(horizon, CONFIG, store);

  assert.equal(
    wallets[0]!.indexRequestedAt,
    null,
    'a fulfilled request must not keep forcing short ticks',
  );
});

test('a pending index request is cleared even when the scan fails', async () => {
  const wallets: DeploymentWallet[] = [{ ...WALLET_A, indexRequestedAt: new Date() }];
  const { store } = memoryStore(wallets);
  const horizon = {
    operations: () => ({
      forAccount: () => ({
        order: () => ({
          limit: () => ({
            cursor: () => ({
              call: async () => {
                throw new Error('horizon exploded');
              },
            }),
            call: async () => {
              throw new Error('horizon exploded');
            },
          }),
        }),
      }),
    }),
    transactions: () => ({ transaction: () => ({ call: async () => ({}) }) }),
  } as unknown as Horizon.Server;

  await runDeploymentWorker(horizon, CONFIG, store);

  // A scan was attempted; leaving the flag set would force short ticks for as
  // long as Horizon stayed down.
  assert.equal(wallets[0]!.indexRequestedAt, null);
});

test('a wallet with no pending request is left alone', async () => {
  const wallets: DeploymentWallet[] = [{ ...WALLET_A }];
  const { store } = memoryStore(wallets);
  const { horizon } = horizonFor(
    () => [],
    () => contractCreationMetaXdr(CONTRACT_ONE),
  );

  await runDeploymentWorker(horizon, CONFIG, store);

  assert.equal(wallets[0]!.indexRequestedAt, null);
});

// ── forward catch-up after backfill (#394) ───────────────────────────────

const BACKFILLED: DeploymentWallet = {
  ...WALLET_A,
  deploymentCursor: 'tok-oldest',
  deploymentBackfilledAt: new Date('2026-09-01T00:00:00Z'),
};

test('the first tick after backfill records a watermark from the newest page', async () => {
  const wallets = [{ ...BACKFILLED }];
  const { store } = memoryStore(wallets);
  // Newest-first, so the first record is the newest.
  const { horizon, calls } = horizonPages([[paymentOp('h9', 'tok-9'), paymentOp('h8', 'tok-8')]]);

  await runDeploymentWorker(horizon, CONFIG, store);

  assert.equal(calls.orderUsed, 'desc', 'seeding a watermark reads newest-first');
  assert.equal(wallets[0]!.deploymentWatermark, 'tok-9');
  assert.equal(calls.pagesFetched, 1, 'seeding is one bounded page, not a walk');
});

test('later ticks resume forward from the watermark rather than a fixed window', async () => {
  const wallets = [{ ...BACKFILLED, deploymentWatermark: 'tok-9' }];
  const { store } = memoryStore(wallets);
  const { horizon, calls } = horizonPages([[paymentOp('h10', 'tok-10')], []]);

  await runDeploymentWorker(horizon, CONFIG, store);

  assert.equal(calls.cursorUsed, 'tok-9', 'resumes from the stored watermark');
  assert.equal(calls.orderUsed, 'asc', 'walks forward, not newest-first');
  assert.equal(wallets[0]!.deploymentWatermark, 'tok-10', 'watermark advances');
});

test('a wallet busier than one page still yields every deployment', async () => {
  // The bug this closes: with a fixed newest-N window, everything below the
  // window between two ticks is lost for good. Walking forward from the
  // watermark reaches all of it.
  const wallets = [{ ...BACKFILLED, deploymentWatermark: 'tok-0' }];
  const { store, contracts } = memoryStore(wallets);

  const pages = [
    [paymentOp('h1', 'tok-1'), paymentOp('h2', 'tok-2')],
    [createContractOp('hash-deep', 'tok-3')],
    [],
  ];
  const { horizon, calls } = horizonPages(pages);
  horizon.transactions = (() => ({
    transaction: () => ({
      call: async () => ({
        result_meta_xdr: contractCreationMetaXdr(CONTRACT_ONE),
        ledger_attr: 2,
        created_at: '2026-09-02T00:00:00Z',
      }),
    }),
  })) as unknown as typeof horizon.transactions;

  await runDeploymentWorker(horizon, CONFIG, store);

  assert.equal(calls.orderUsed, 'asc');
  assert.ok(
    contracts.has(CONTRACT_ONE),
    'a deployment beyond the first page was still found by the forward walk',
  );
  assert.equal(wallets[0]!.deploymentWatermark, 'tok-3');
});

test('forward catch-up persists the watermark per page, not once at the end', async () => {
  // A crash mid-catch-up must not re-read pages already examined; on a wallet
  // that is thousands of operations behind that is the difference between
  // making progress and never catching up.
  const wallets = [{ ...BACKFILLED, deploymentWatermark: 'tok-0' }];
  const writes: (string | null)[] = [];
  const { store } = memoryStore(wallets);
  const inner = store.wallet.update;
  store.wallet.update = async (args) => {
    if ('deploymentWatermark' in args.data) writes.push(args.data.deploymentWatermark ?? null);
    return inner(args);
  };

  const { horizon } = horizonPages([
    [paymentOp('h1', 'tok-1')],
    [paymentOp('h2', 'tok-2')],
    [paymentOp('h3', 'tok-3')],
    [],
  ]);

  await runDeploymentWorker(horizon, CONFIG, store);

  assert.deepEqual(writes, ['tok-1', 'tok-2', 'tok-3'], 'one write per page walked');
});

test('backfill persists its cursor per page, not once at the end', async () => {
  const wallets = [{ ...WALLET_A }];
  const writes: (string | null)[] = [];
  const { store } = memoryStore(wallets);
  const inner = store.wallet.update;
  store.wallet.update = async (args) => {
    if ('deploymentCursor' in args.data && !args.data.deploymentBackfilledAt) {
      writes.push(args.data.deploymentCursor ?? null);
    }
    return inner(args);
  };

  const { horizon } = horizonPages([
    [paymentOp('h3', 'tok-3')],
    [paymentOp('h2', 'tok-2')],
    [paymentOp('h1', 'tok-1')],
  ]);

  await runDeploymentWorker(horizon, CONFIG, store);

  assert.deepEqual(writes, ['tok-3', 'tok-2', 'tok-1'], 'one write per page walked');
  assert.ok(wallets[0]!.deploymentBackfilledAt, 'and completion is still recorded');
});

// ---------------------------------------------------------------------------
// Recorded Horizon responses (#974)
//
// The tests above stand in for Horizon with records written by hand. Below,
// the server is the SDK's own `Horizon.Server` and only the network is
// replaced, by `replayHorizon`, which answers from `@signet/fixtures`. So the
// `function` value, the paging and the transaction record are what Horizon
// sends, and a request this file has no recording for shows in `unanswered`.
// ---------------------------------------------------------------------------

const DEPLOYER = 'GC6IQQHUT4BXZYCJEM4AOKFD6ASWSXCEDXYPVA5NFKXSGOSRJX72KJMC';

/** The backward walk's request for what is older than `cursor`, with the query in name order. */
const operationsOlderThan = (account: string, cursor: string) =>
  `/accounts/${account}/operations?cursor=${cursor}&limit=50&order=desc`;

/**
 * A Horizon page of `records`, linked to what is older than the last of them
 * (or than `cursor`), with the links Horizon writes. The SDK follows them on
 * the server it was given, whatever host they name.
 */
function pageOf(account: string, cursor: string, records: Array<{ paging_token: string }>) {
  const older = records.length > 0 ? records[records.length - 1]!.paging_token : cursor;
  const href = (c: string, order: string) =>
    `https://horizon-testnet.stellar.org/accounts/${account}/operations?cursor=${c}&limit=50&order=${order}`;
  return {
    _links: {
      self: { href: href(cursor, 'desc') },
      next: { href: href(older, 'desc') },
      prev: { href: href(records[0]?.paging_token ?? cursor, 'asc') },
    },
    _embedded: { records },
  };
}

/** The contract address a recorded RPC transaction returned, read from its result meta. */
function returnedContract(resultMetaXdr: string): string {
  const returned = xdr.TransactionMeta.fromXDR(resultMetaXdr, 'base64')
    .v4()
    .sorobanMeta()!
    .returnValue()!;
  return StrKey.encodeContract(
    Buffer.from(returned.address().contractId() as unknown as Uint8Array),
  );
}

test('recorded: a create-contract operation becomes a Contract row at the address its transaction returned', async () => {
  // The operation, its Horizon transaction and its RPC transaction are three
  // recordings of one deployment (dd815593…).
  const op = loadFixture('horizon-create-contract-operation');
  const horizonTx = loadFixture('horizon-contract-deploy-tx');
  const rpcTx = loadFixture('deploy-get-transaction');
  assert.equal(op.transaction_hash, horizonTx.hash);
  assert.equal(rpcTx.txHash, horizonTx.hash);
  // Horizon prints the type name twice. The record is used as it was recorded.
  assert.equal(op['function'], 'HostFunctionTypeHostFunctionTypeCreateContract');

  // A wallet whose backward walk has reached this operation and has nothing
  // older left. Two things here are put together from the recordings, not
  // recorded as such:
  // - the page holds this one record. On Horizon it is followed by 49 older
  //   ones, which would each need their transaction recorded;
  // - the transaction carries the result meta the RPC recorded for it.
  //   Horizon itself sends none (see the last test in this file).
  const cursor = String(BigInt(op.paging_token) + 1n);
  const wallet: DeploymentWallet = {
    ...WALLET_A,
    id: 'deployer',
    pubkey: DEPLOYER,
    deploymentCursor: cursor,
  };
  const recorded = replayHorizon([
    { path: operationsOlderThan(DEPLOYER, cursor), body: pageOf(DEPLOYER, cursor, [op]) },
    {
      path: operationsOlderThan(DEPLOYER, op.paging_token),
      body: pageOf(DEPLOYER, op.paging_token, []),
    },
    {
      path: `/transactions/${horizonTx.hash}`,
      body: { ...horizonTx, result_meta_xdr: rpcTx.resultMetaXdr },
    },
  ]);
  const { store, contracts } = memoryStore([wallet]);
  let result;
  try {
    result = await runDeploymentWorker(createHorizonServer(recorded.url), CONFIG, store);
  } finally {
    recorded.restore();
  }

  assert.deepEqual(recorded.unanswered, []);
  assert.equal(result.contractsFound, 1);
  assert.equal(contracts.size, 1);
  const [contract] = [...contracts.values()];
  assert.equal(contract!.address, returnedContract(rpcTx.resultMetaXdr!));
  assert.equal(contract!.deployTxHash, horizonTx.hash);
  assert.equal(contract!.deployerPubkey, DEPLOYER);
  assert.equal(contract!.walletId, 'deployer');
  assert.equal(contract!.deployedAt.toISOString(), new Date(horizonTx.created_at).toISOString());
  assert.equal(result.highestLedger, horizonTx.ledger);
  assert.ok(wallet.deploymentBackfilledAt);
});

/** The deployer's first four operations and the empty page after them, as recorded. */
function walkToTheStartOfTheDeployer() {
  const firstPage = loadFixtureEnvelope<HorizonOperationsPage>(
    'horizon-account-operations-first-page',
  );
  const end = loadFixtureEnvelope('horizon-account-operations-end');
  const tx = loadFixtureEnvelope<HorizonTransactionResult>('horizon-create-contract-v2-tx');
  const cursor = new URL(firstPage.request.methodOrPath, 'https://h').searchParams.get('cursor')!;
  const wallet: DeploymentWallet = {
    ...WALLET_A,
    id: 'deployer',
    pubkey: DEPLOYER,
    deploymentCursor: cursor,
  };
  return { firstPage, end, tx, cursor, wallet };
}

test("recorded: the walk over the deployer's first operations asks for its create-contract (V2) transaction, and ends", async () => {
  const { firstPage, end, tx, cursor, wallet } = walkToTheStartOfTheDeployer();
  const records = firstPage.payload._embedded.records;
  // Two invocations, the create-contract (V2), and the account's funding.
  assert.deepEqual(
    records.map((op) => op['function'] ?? op.type),
    [
      'HostFunctionTypeHostFunctionTypeInvokeContract',
      'HostFunctionTypeHostFunctionTypeInvokeContract',
      'HostFunctionTypeHostFunctionTypeCreateContractV2',
      'create_account',
    ],
  );

  const replay = replayHorizon([firstPage, end, tx]);
  const { store } = memoryStore([wallet]);
  let result;
  try {
    result = await runDeploymentWorker(createHorizonServer(replay.url), CONFIG, store);
  } finally {
    replay.restore();
  }

  const funding = records[3]!;
  // One page, the transaction of the one deployment in it, then the empty
  // page that ends the walk. Every request is one Horizon answered.
  assert.deepEqual(replay.requests, [
    operationsOlderThan(DEPLOYER, cursor),
    `/transactions/${tx.payload.hash}`,
    operationsOlderThan(DEPLOYER, funding.paging_token),
  ]);
  assert.deepEqual(replay.unanswered, []);
  assert.equal(result.walletsScanned, 1);
  assert.equal(wallet.deploymentCursor, funding.paging_token);
  assert.ok(wallet.deploymentBackfilledAt);
  // The highest ledger seen is the newest operation's: a paging token's upper 32 bits.
  assert.equal(result.highestLedger, Number(BigInt(records[0]!.paging_token) >> 32n));
  assert.ok(result.highestLedger > tx.payload.ledger);
});

test(
  "recorded: the deployer's create-contract (V2) operation becomes a Contract row",
  async () => {
    const { firstPage, end, tx, wallet } = walkToTheStartOfTheDeployer();
    // Nothing is added to the transaction here: it is what Horizon returned.
    assert.equal(tx.payload.result_meta_xdr, undefined);

    const replay = replayHorizon([firstPage, end, tx]);
    const { store, contracts } = memoryStore([wallet]);
    let result;
    try {
      result = await runDeploymentWorker(createHorizonServer(replay.url), CONFIG, store);
    } finally {
      replay.restore();
    }

    // The address is the hash of the operation's deployer and salt, and it is
    // the contract the deployer's next two operations call: `@signet/fixtures`
    // checks both in `index.test.ts`.
    assert.equal(result.contractsFound, 1);
    assert.deepEqual(
      [...contracts.keys()],
      ['CAII4K5S4GJPBSYXT4K2ZKYSEEAY6TA7GCTDIINFBATORY4N7PINPPPB'],
    );
  },
);

// ── create-contract without result_meta_xdr (#1099) ──────────────────────────

async function runWithoutMeta(op: Record<string, unknown>) {
  const { store, contracts } = memoryStore([{ ...WALLET_A }]);
  const { horizon } = horizonPages([[op as ReturnType<typeof createContractOp>]]);
  horizon.transactions = (() => ({
    transaction: () => ({
      call: async () => ({ ledger_attr: 2, created_at: '2026-01-01T00:00:00Z' }),
    }),
  })) as unknown as Horizon.Server['transactions'];
  const result = await runDeploymentWorker(horizon, CONFIG, store);
  return { result, contracts };
}

const DERIVABLE = {
  address: 'GC6IQQHUT4BXZYCJEM4AOKFD6ASWSXCEDXYPVA5NFKXSGOSRJX72KJMC',
  salt: '6212150992010835172806754701593361986417776031363998269113285758751941138413',
};

test('without meta, a failed create-contract records nothing', async () => {
  const { contracts } = await runWithoutMeta({
    ...createContractOp('h-failed', 'tok-1'),
    ...DERIVABLE,
    transaction_successful: false,
  });
  assert.equal(contracts.size, 0);
});

test('without meta, an asset contract or a malformed salt records nothing', async () => {
  for (const fields of [
    { address: '', salt: '' },
    { ...DERIVABLE, salt: 'not-a-number' },
    { ...DERIVABLE, salt: (1n << 256n).toString() },
  ]) {
    const { contracts } = await runWithoutMeta({
      ...createContractOp('h-none', 'tok-1'),
      ...fields,
      transaction_successful: true,
    });
    assert.equal(contracts.size, 0);
  }
});

// ── transient tx fetch failure stops walk and resumes (#962) ─────────────────

const CONTRACT_THREE = StrKey.encodeContract(Buffer.alloc(32, 3));

test('backfill stops at transient tx fetch failure and resumes on next tick', async () => {
  const wallets = [{ ...WALLET_A }];
  const { store, contracts } = memoryStore(wallets);

  const ops = [
    createContractOp('h1', 'tok-1'),
    createContractOp('h2', 'tok-2'),
    createContractOp('h3', 'tok-3'),
  ];

  let failH2 = true;
  const horizon = {
    operations: () => ({
      forAccount: () => ({
        order: () => ({
          limit: () => ({
            cursor: (c: string) => ({
              call: async () => ({
                records: c === 'tok-1' ? ops.slice(1) : [],
                next: async () => ({ records: [] }),
              }),
            }),
            call: async () => ({
              records: ops,
              next: async () => ({ records: [] }),
            }),
          }),
        }),
      }),
    }),
    transactions: () => ({
      transaction: (hash: string) => ({
        call: async () => {
          if (hash === 'h1') {
            return {
              result_meta_xdr: contractCreationMetaXdr(CONTRACT_ONE),
              ledger_attr: 1001,
              created_at: '2026-01-01T00:00:00Z',
            };
          }
          if (hash === 'h2') {
            if (failH2) throw new Error('Horizon returned status 429');
            return {
              result_meta_xdr: contractCreationMetaXdr(CONTRACT_TWO),
              ledger_attr: 1002,
              created_at: '2026-01-02T00:00:00Z',
            };
          }
          if (hash === 'h3') {
            return {
              result_meta_xdr: contractCreationMetaXdr(CONTRACT_THREE),
              ledger_attr: 1003,
              created_at: '2026-01-03T00:00:00Z',
            };
          }
          throw new Error('unknown tx');
        },
      }),
    }),
  } as unknown as Horizon.Server;

  // First tick: h2 throws transient error 429
  const res1 = await runDeploymentWorker(horizon, CONFIG, store);
  assert.equal(res1.walletsStopped, 1);
  assert.equal(res1.contractsFound, 1);
  assert.equal(wallets[0]!.deploymentCursor, 'tok-1', 'saved cursor is the first op token');
  assert.equal(wallets[0]!.deploymentBackfilledAt, null, 'backfill has not finished');
  assert.ok(contracts.has(CONTRACT_ONE));
  assert.ok(!contracts.has(CONTRACT_TWO));

  // Second tick: h2 succeeds
  failH2 = false;
  const res2 = await runDeploymentWorker(horizon, CONFIG, store);
  assert.equal(res2.walletsStopped, 0);
  assert.equal(res2.contractsFound, 2);
  assert.equal(wallets[0]!.deploymentCursor, 'tok-3');
  assert.ok(wallets[0]!.deploymentBackfilledAt, 'backfill finished');
  assert.ok(contracts.has(CONTRACT_TWO));
  assert.ok(contracts.has(CONTRACT_THREE));
});

test('forward scan stops at transient tx fetch failure and resumes on next tick', async () => {
  const wallets = [{ ...BACKFILLED, deploymentWatermark: 'tok-0' }];
  const { store, contracts } = memoryStore(wallets);

  const ops = [
    createContractOp('h1', 'tok-1'),
    createContractOp('h2', 'tok-2'),
    createContractOp('h3', 'tok-3'),
  ];

  let failH2 = true;
  const horizon = {
    operations: () => ({
      forAccount: () => ({
        order: () => ({
          limit: () => ({
            cursor: (c: string) => ({
              call: async () => ({
                records: c === 'tok-0' ? ops : c === 'tok-1' ? ops.slice(1) : [],
                next: async () => ({ records: [] }),
              }),
            }),
            call: async () => ({
              records: ops,
              next: async () => ({ records: [] }),
            }),
          }),
        }),
      }),
    }),
    transactions: () => ({
      transaction: (hash: string) => ({
        call: async () => {
          if (hash === 'h1') {
            return {
              result_meta_xdr: contractCreationMetaXdr(CONTRACT_ONE),
              ledger_attr: 1001,
              created_at: '2026-01-01T00:00:00Z',
            };
          }
          if (hash === 'h2') {
            if (failH2) throw new Error('Horizon returned status 503');
            return {
              result_meta_xdr: contractCreationMetaXdr(CONTRACT_TWO),
              ledger_attr: 1002,
              created_at: '2026-01-02T00:00:00Z',
            };
          }
          if (hash === 'h3') {
            return {
              result_meta_xdr: contractCreationMetaXdr(CONTRACT_THREE),
              ledger_attr: 1003,
              created_at: '2026-01-03T00:00:00Z',
            };
          }
          throw new Error('unknown tx');
        },
      }),
    }),
  } as unknown as Horizon.Server;

  // First tick: h2 throws transient error 503
  const res1 = await runDeploymentWorker(horizon, CONFIG, store);
  assert.equal(res1.walletsStopped, 1);
  assert.equal(res1.contractsFound, 1);
  assert.equal(wallets[0]!.deploymentWatermark, 'tok-1', 'saved watermark is the first op token');
  assert.ok(contracts.has(CONTRACT_ONE));
  assert.ok(!contracts.has(CONTRACT_TWO));

  // Second tick: h2 succeeds
  failH2 = false;
  const res2 = await runDeploymentWorker(horizon, CONFIG, store);
  assert.equal(res2.walletsStopped, 0);
  assert.equal(res2.contractsFound, 2);
  assert.equal(wallets[0]!.deploymentWatermark, 'tok-3');
  assert.ok(contracts.has(CONTRACT_TWO));
  assert.ok(contracts.has(CONTRACT_THREE));
});

test('seeding a watermark saves none when a transaction fetch fails transiently, and re-seeds next tick', async () => {
  const wallets: DeploymentWallet[] = [{ ...BACKFILLED, deploymentWatermark: null }];
  const { store, contracts } = memoryStore(wallets);

  // The seed page is newest-first: h3 is the newest, h1 the oldest.
  const ops = [
    createContractOp('h3', 'tok-3'),
    createContractOp('h2', 'tok-2'),
    createContractOp('h1', 'tok-1'),
  ];
  const metaFor: Record<string, string> = {
    h1: CONTRACT_ONE,
    h2: CONTRACT_TWO,
    h3: CONTRACT_THREE,
  };

  let failH2 = true;
  const horizon = {
    operations: () => ({
      forAccount: () => ({
        order: () => ({
          limit: () => ({
            cursor: () => ({
              call: async () => ({ records: [], next: async () => ({ records: [] }) }),
            }),
            call: async () => ({ records: ops, next: async () => ({ records: [] }) }),
          }),
        }),
      }),
    }),
    transactions: () => ({
      transaction: (hash: string) => ({
        call: async () => {
          if (hash === 'h2' && failH2) throw new Error('Horizon returned status 503');
          const address = metaFor[hash];
          if (!address) throw new Error('unknown tx');
          return {
            result_meta_xdr: contractCreationMetaXdr(address),
            ledger_attr: 1000,
            created_at: '2026-01-01T00:00:00Z',
          };
        },
      }),
    }),
  } as unknown as Horizon.Server;

  // First tick: h3 is recorded, h2 fails. A watermark at tok-3 would make the
  // next forward check start after h2 and lose it, so none is saved.
  const res1 = await runDeploymentWorker(horizon, CONFIG, store);
  assert.equal(res1.walletsStopped, 1);
  assert.equal(res1.contractsFound, 1);
  assert.ok(contracts.has(CONTRACT_THREE));
  assert.ok(!contracts.has(CONTRACT_TWO));
  assert.ok(!contracts.has(CONTRACT_ONE));
  assert.equal(wallets[0]!.deploymentWatermark ?? null, null, 'no watermark after a stopped seed');

  // Second tick: the seed runs again, h3 is deduped by deployTxHash, and the
  // rest are recorded before the watermark is saved at the newest operation.
  failH2 = false;
  const res2 = await runDeploymentWorker(horizon, CONFIG, store);
  assert.equal(res2.walletsStopped, 0);
  assert.equal(res2.contractsFound, 2);
  assert.ok(contracts.has(CONTRACT_TWO));
  assert.ok(contracts.has(CONTRACT_ONE));
  assert.equal(contracts.size, 3);
  assert.equal(wallets[0]!.deploymentWatermark, 'tok-3');
});

test('a 404 on the transaction fetch still advances past the operation', async () => {
  const wallets = [{ ...BACKFILLED, deploymentWatermark: 'tok-0' }];
  const { store, contracts } = memoryStore(wallets);

  const ops = [
    createContractOp('h-404', 'tok-1'),
    createContractOp('h-ok', 'tok-2'),
  ];

  const horizon = {
    operations: () => ({
      forAccount: () => ({
        order: () => ({
          limit: () => ({
            cursor: () => ({
              call: async () => ({
                records: ops,
                next: async () => ({ records: [] }),
              }),
            }),
            call: async () => ({
              records: ops,
              next: async () => ({ records: [] }),
            }),
          }),
        }),
      }),
    }),
    transactions: () => ({
      transaction: (hash: string) => ({
        call: async () => {
          if (hash === 'h-404') {
            const err = new Error('Transaction not found: 404');
            throw err;
          }
          if (hash === 'h-ok') {
            return {
              result_meta_xdr: contractCreationMetaXdr(CONTRACT_TWO),
              ledger_attr: 1002,
              created_at: '2026-01-02T00:00:00Z',
            };
          }
          throw new Error('unknown tx');
        },
      }),
    }),
  } as unknown as Horizon.Server;

  const res = await runDeploymentWorker(horizon, CONFIG, store);
  assert.equal(res.walletsStopped, 0);
  assert.equal(res.contractsFound, 1);
  assert.equal(wallets[0]!.deploymentWatermark, 'tok-2', 'advances past the 404 op');
  assert.ok(contracts.has(CONTRACT_TWO));
});
