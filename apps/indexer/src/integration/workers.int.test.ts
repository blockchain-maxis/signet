import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { PrismaClient, Prisma } from '@signet/db';
import { xdr, StrKey, Address, Contract, rpc, type Horizon } from '@stellar/stellar-sdk';
import claimFixture from '../../../../packages/fixtures/data/claim-get-transaction.json' with { type: 'json' };
import { runDeploymentWorker } from '../workers/deployment.js';
import { runInvocationsWorker, type SorobanInvocationsRpc } from '../workers/invocations.js';
import { runActivityWorker } from '../workers/activity.js';
import { runPruningWorker } from '../workers/prune.js';
import { runExecutableRefreshWorker, type SorobanRpcLike } from '../workers/executable-refresh.js';
import type { IndexerConfig } from '../config.js';
import { rollUpContractUsage } from '../workers/usage.js';
import { advisoryLock, singleConnectionUrl, withTickLock } from '../run-once.js';
import type { ReadExecutable } from '../contract-executable.js';

const dbUrl = process.env.INDEXER_TEST_DATABASE_URL;
const shouldRun = Boolean(dbUrl);

test('Indexer workers integration with real migrated Postgres', { skip: !shouldRun }, async (t) => {
  const prisma = new PrismaClient({
    datasources: { db: { url: dbUrl } },
    log: ['error'],
  });

  // Every indexer-related table, in dependency order. The suite shares its
  // database with the e2e run that follows it in CI, so it leaves no rows
  // behind: the tables are emptied before each case and once more at the end.
  async function wipe() {
    await prisma.contractSnapshot.deleteMany();
    await prisma.contractInvocation.deleteMany();
    await prisma.contractInvocationGap.deleteMany();
    await prisma.contractUsageDaily.deleteMany();
    await prisma.contractWasmVersion.deleteMany();
    await prisma.operation.deleteMany();
    await prisma.pairingState.deleteMany();
    await prisma.contract.deleteMany();
    await prisma.wallet.deleteMany();
    await prisma.profile.deleteMany();
    await prisma.indexerCursor.deleteMany();
  }

  t.before(async () => {
    // Ensure migrations are deployed against the test database
    try {
      execSync('pnpm db:deploy', {
        env: { ...process.env, DATABASE_URL: dbUrl },
        stdio: 'ignore',
      });
    } catch {
      // Migrations may already be deployed in CI
    }
  });

  t.beforeEach(wipe);

  t.after(async () => {
    try {
      await wipe();
    } finally {
      await prisma.$disconnect();
    }
  });

  const CONTRACT_ONE = 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526';
  const WASM_HASH = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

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

  await t.test('deployment worker creates a Contract and a ContractWasmVersion', async () => {
    const profile = await prisma.profile.create({
      data: { handle: 'deployer-alice' },
    });
    const wallet = await prisma.wallet.create({
      data: {
        pubkey: 'GBNTPIH54YJW4SFUIF2L7PBARVQZVSRKVE72OKN5IZC2CXMAEQI3VWCA',
        profileId: profile.id,
        source: 'onchain',
      },
    });

    const horizon = {
      operations: () => ({
        forAccount: () => ({
          order: () => ({
            limit: () => ({
              cursor: () => ({
                call: async () => ({
                  records: [
                    {
                      type: 'invoke_host_function',
                      function: 'HostFunctionTypeCreateContract',
                      transaction_hash: 'deploy-tx-1',
                      paging_token: 'tok-1',
                    },
                  ],
                  next: async () => ({ records: [], next: async () => ({ records: [] }) }),
                }),
              }),
              call: async () => ({
                records: [
                  {
                    type: 'invoke_host_function',
                    function: 'HostFunctionTypeCreateContract',
                    transaction_hash: 'deploy-tx-1',
                    paging_token: 'tok-1',
                  },
                ],
                next: async () => ({ records: [], next: async () => ({ records: [] }) }),
              }),
            }),
          }),
        }),
      }),
      transactions: () => ({
        transaction: () => ({
          call: async () => ({
            result_meta_xdr: contractCreationMetaXdr(CONTRACT_ONE),
            ledger_attr: 100,
            created_at: '2026-01-01T00:00:00Z',
          }),
        }),
      }),
    } as unknown as Horizon.Server;

    const executableReader: ReadExecutable = async () => ({
      type: 'wasm',
      wasmHash: WASM_HASH,
    });

    const result = await runDeploymentWorker(
      horizon,
      { network: 'testnet' } as any,
      prisma,
      executableReader,
    );

    assert.equal(result.contractsFound, 1);

    const contract = await prisma.contract.findUnique({
      where: { address: CONTRACT_ONE },
    });
    assert.ok(contract, 'Contract row should be created in Postgres');
    assert.equal(contract.walletId, wallet.id);
    assert.equal(contract.wasmHash, WASM_HASH);
    assert.equal(contract.executableType, 'wasm');

    const wasmVersion = await prisma.contractWasmVersion.findUnique({
      where: {
        contractId_wasmHash: {
          contractId: contract.id,
          wasmHash: WASM_HASH,
        },
      },
    });
    assert.ok(wasmVersion, 'ContractWasmVersion row should be created in Postgres');
    assert.equal(wasmVersion.contractId, contract.id);
    assert.equal(wasmVersion.wasmHash, WASM_HASH);
    assert.equal(wasmVersion.observedLedger, 100);
    // #1233: the discovery row names the deploy transaction and the deployer.
    assert.equal(wasmVersion.upgradeTxHash, 'deploy-tx-1');
    assert.equal(wasmVersion.upgradeLedger, 100);
    assert.equal(wasmVersion.upgradedBy, wallet.pubkey);
    assert.equal(wasmVersion.attribution, 'deploy');
  });

  await t.test(
    'invocations worker stores missing-meta invocation as SQL NULL in changed column',
    async () => {
      const profile = await prisma.profile.create({
        data: { handle: 'caller-bob' },
      });
      const wallet = await prisma.wallet.create({
        data: {
          pubkey: 'GCWEY5SG6LEGTI6MJ7BTS5FF22DDBZN3E6BS4AFFB44BNOAE4A5V4PWE',
          profileId: profile.id,
          source: 'onchain',
        },
      });
      const contract = await prisma.contract.create({
        data: {
          address: 'CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN',
          walletId: wallet.id,
          deployerPubkey: wallet.pubkey,
          deployedAt: new Date(),
          deployTxHash: 'init-deploy-tx',
          network: 'testnet',
        },
      });

      // Payload with missing resultMetaXdr
      const txPayload = {
        ...claimFixture.payload,
        resultMetaXdr: null,
      };

      const mockRpc = {
        getLatestLedger: async () => ({ sequence: 4887010 }) as any,
        getEvents: async () => ({
          latestLedger: 4887010,
          events: [
            {
              ledger: txPayload.ledger,
              txHash: txPayload.txHash,
            } as any,
          ],
        }),
        getTransaction: async (hash: string) => {
          if (hash === txPayload.txHash) {
            return txPayload as any;
          }
          return { status: 'NOT_FOUND' } as any;
        },
      } as unknown as SorobanInvocationsRpc;

      const res = await runInvocationsWorker(mockRpc, { eventWindowLedgers: 8000 }, prisma);
      assert.equal(res.invocationsUpserted, 1);

      const inv = await prisma.contractInvocation.findUnique({
        where: { id: `${txPayload.txHash}:${contract.id}` },
      });
      assert.ok(inv, 'Invocation row should be created');
      assert.equal(inv.contractId, contract.id);
      assert.equal(inv.changed, null, 'Prisma reads SQL NULL as javascript null');

      // Verify via raw SQL that the column is truly SQL NULL in PostgreSQL
      const rawRows = await prisma.$queryRawUnsafe<Array<{ changed: unknown }>>(
        'SELECT "changed" FROM "ContractInvocation" WHERE id = $1',
        `${txPayload.txHash}:${contract.id}`,
      );
      assert.equal(rawRows.length, 1);
      assert.equal(rawRows[0]!.changed, null, 'Postgres column must be SQL NULL');
    },
  );

  await t.test('invocations worker records a gap once and extends it on a repeat', async () => {
    const profile = await prisma.profile.create({ data: { handle: 'gap-user' } });
    const wallet = await prisma.wallet.create({
      data: {
        pubkey: 'GCWEY5SG6LEGTI6MJ7BTS5FF22DDBZN3E6BS4AFFB44BNOAE4A5V4PWE',
        profileId: profile.id,
        source: 'onchain',
      },
    });
    const contract = await prisma.contract.create({
      data: {
        address: 'CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN',
        walletId: wallet.id,
        deployerPubkey: wallet.pubkey,
        deployedAt: new Date(),
        deployTxHash: 'gap-deploy-tx',
        network: 'testnet',
        invocationsReadThrough: 80_000,
      },
    });
    await prisma.contractInvocation.create({
      data: {
        id: `gap-seed:${contract.id}`,
        contractId: contract.id,
        txHash: 'gap-seed',
        ledger: 80_000,
        createdAt: new Date(),
        sourceAccount: wallet.pubkey,
        function: 'claim',
        successful: true,
        readOnly: [],
        readWrite: [],
        eventsContractIds: [],
      },
    });

    const tip = { sequence: 100_000 };
    const rpc = {
      getLatestLedger: async () => ({ sequence: tip.sequence }) as any,
      getEvents: async () => ({ latestLedger: tip.sequence, events: [] }),
      getTransaction: async () => ({ status: 'NOT_FOUND' }) as any,
    } as unknown as SorobanInvocationsRpc;

    const first = await runInvocationsWorker(rpc, { eventWindowLedgers: 8000 }, prisma);
    assert.equal(first.gapsRecorded, 1);
    const [recorded] = await prisma.contractInvocationGap.findMany({
      where: { contractId: contract.id },
    });
    assert.equal(recorded?.fromLedger, 80_001);
    assert.equal(recorded?.toLedger, 91_999);

    // As if that run had failed before saving its read-through: the next run
    // finds the same start, which the unique index turns into an extension.
    await prisma.contract.update({
      where: { id: contract.id },
      data: { invocationsReadThrough: 80_000 },
    });
    tip.sequence = 100_720;
    const second = await runInvocationsWorker(rpc, { eventWindowLedgers: 8000 }, prisma);
    assert.equal(second.gapsRecorded, 0);
    const gaps = await prisma.contractInvocationGap.findMany({
      where: { contractId: contract.id },
    });
    assert.equal(gaps.length, 1);
    assert.equal(gaps[0]!.toLedger, 92_719);
    assert.ok(gaps[0]!.detectedAt > recorded!.detectedAt, 'detectedAt moves with toLedger');
  });

  await t.test(
    'refresh worker attributes an upgrade from a captured invocation (#1233)',
    async () => {
      const address = 'CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN';
      const upgrader = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';
      const oldHash = 'aa'.repeat(32);
      const newHash = 'bb'.repeat(32);
      const lastCheck = new Date('2026-09-26T06:00:00Z');
      const instanceKey = new Contract(address).getFootprint().toXDR('base64');

      const profile = await prisma.profile.create({ data: { handle: 'upgrade-carol' } });
      const wallet = await prisma.wallet.create({
        data: {
          pubkey: 'GCWEY5SG6LEGTI6MJ7BTS5FF22DDBZN3E6BS4AFFB44BNOAE4A5V4PWE',
          profileId: profile.id,
          source: 'onchain',
        },
      });
      const contract = await prisma.contract.create({
        data: {
          address,
          walletId: wallet.id,
          deployerPubkey: wallet.pubkey,
          deployedAt: new Date('2026-09-01T00:00:00Z'),
          deployTxHash: 'deploy-tx',
          network: 'testnet',
          wasmHash: oldHash,
          executableType: 'wasm',
          wasmHashCheckedAt: lastCheck,
        },
      });
      const captured = (txHash: string, ledger: number, changed: string[]) => ({
        id: `${txHash}:${contract.id}`,
        contractId: contract.id,
        txHash,
        ledger,
        createdAt: new Date(lastCheck.getTime() + ledger * 1000),
        sourceAccount: upgrader,
        successful: true,
        readOnly: [],
        readWrite: [instanceKey],
        changed,
        eventsContractIds: [],
      });
      await prisma.contractInvocation.createMany({
        data: [
          // The upgrade, then a newer write to some other key: only the first is a candidate.
          captured('upgrade-tx', 2000, [instanceKey]),
          captured('unrelated-tx', 2100, ['AAAABgAAAAE=']),
        ],
      });

      const entry = (hash: string) => {
        const instance = new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(hash, 'hex')),
          storage: null,
        });
        return xdr.LedgerEntryData.contractData(
          new xdr.ContractDataEntry({
            contract: Address.fromString(address).toScAddress(),
            key: xdr.ScVal.scvLedgerKeyContractInstance(),
            durability: xdr.ContractDataDurability.persistent(),
            val: xdr.ScVal.scvContractInstance(instance),
            ext: new xdr.ExtensionPoint(0),
          }),
        );
      };
      const ledgerEntry = (hash: string) =>
        new xdr.LedgerEntry({
          lastModifiedLedgerSeq: 1,
          data: entry(hash),
          ext: new xdr.LedgerEntryExt(0),
        });
      const upgradeMeta = new xdr.TransactionMeta(
        4,
        new xdr.TransactionMetaV4({
          ext: new xdr.ExtensionPoint(0),
          txChangesBefore: [],
          operations: [
            new xdr.OperationMetaV2({
              ext: new xdr.ExtensionPoint(0),
              changes: [
                xdr.LedgerEntryChange.ledgerEntryState(ledgerEntry(oldHash)),
                xdr.LedgerEntryChange.ledgerEntryUpdated(ledgerEntry(newHash)),
              ],
              events: [],
            }),
          ],
          txChangesAfter: [],
          sorobanMeta: null,
          events: [],
          diagnosticEvents: [],
        }),
      );

      const fetched: string[] = [];
      const soroban: SorobanRpcLike = {
        getLedgerEntries: async () =>
          ({
            latestLedger: 5000,
            entries: [{ key: new Contract(address).getFootprint(), val: entry(newHash) }],
          }) as any,
        getTransaction: async (hash: string) => {
          fetched.push(hash);
          return {
            status: rpc.Api.GetTransactionStatus.SUCCESS,
            resultMetaXdr: upgradeMeta,
          } as unknown as rpc.Api.GetTransactionResponse;
        },
      };

      const result = await runExecutableRefreshWorker(
        soroban,
        { executableRefreshIntervalMs: 21_600_000 } as IndexerConfig,
        prisma,
        new Date('2026-09-26T12:00:00Z'),
      );

      assert.equal(result.wasmChanged, 1);
      // Postgres' array_contains matched only the write to the instance key.
      assert.deepEqual(fetched, ['upgrade-tx']);
      const version = await prisma.contractWasmVersion.findUnique({
        where: { contractId_wasmHash: { contractId: contract.id, wasmHash: newHash } },
      });
      assert.ok(version, 'the version row is written');
      assert.equal(version.observedLedger, 5000);
      assert.equal(version.upgradeTxHash, 'upgrade-tx');
      assert.equal(version.upgradeLedger, 2000);
      assert.equal(version.upgradedBy, upgrader);
      assert.equal(version.attribution, 'invocation');
      const updated = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } });
      assert.equal(updated.wasmHash, newHash);
    },
  );
  await t.test('daily usage rolls up into one row per contract and UTC day (#1235)', async () => {
    const profile = await prisma.profile.create({ data: { handle: 'usage-dana' } });
    const wallet = await prisma.wallet.create({
      data: {
        pubkey: 'GCWEY5SG6LEGTI6MJ7BTS5FF22DDBZN3E6BS4AFFB44BNOAE4A5V4PWE',
        profileId: profile.id,
        source: 'onchain',
      },
    });
    const contract = await prisma.contract.create({
      data: {
        address: 'CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN',
        walletId: wallet.id,
        deployerPubkey: wallet.pubkey,
        deployedAt: new Date('2026-09-01T00:00:00Z'),
        deployTxHash: 'deploy-tx',
        network: 'testnet',
      },
    });
    const row = (txHash: string, at: string, ledger: number, sourceAccount: string) => ({
      id: `${txHash}:${contract.id}`,
      contractId: contract.id,
      txHash,
      ledger,
      createdAt: new Date(at),
      sourceAccount,
      successful: true,
      readOnly: [],
      readWrite: [],
      eventsContractIds: [],
    });
    await prisma.contractInvocation.createMany({
      data: [
        row('tx-1', '2026-09-25T08:00:00Z', 100, 'GALICE'),
        row('tx-2', '2026-09-25T23:59:59Z', 110, 'GBOB'),
        row('tx-3', '2026-09-26T00:00:00Z', 120, 'GALICE'),
      ],
    });

    const now = new Date('2026-09-27T12:00:00Z');
    assert.equal(await rollUpContractUsage(prisma, contract.id, now), 2);
    assert.equal(await rollUpContractUsage(prisma, contract.id, now), 0, 'a rerun changes nothing');

    const days = await prisma.contractUsageDaily.findMany({
      where: { contractId: contract.id },
      orderBy: { day: 'asc' },
    });
    assert.deepEqual(
      days.map((d) => [d.day.toISOString(), d.invocations, d.distinctSourceAccounts, d.partial]),
      [
        ['2026-09-25T00:00:00.000Z', 2, 2, true],
        ['2026-09-26T00:00:00.000Z', 1, 1, false],
      ],
    );

    // The unique key: a second row for the same contract and day is refused.
    await assert.rejects(
      prisma.contractUsageDaily.create({
        data: {
          contractId: contract.id,
          day: new Date('2026-09-25T00:00:00Z'),
          invocations: 9,
          failedInvocations: 0,
          distinctSourceAccounts: 9,
          firstLedger: 1,
          lastLedger: 1,
          partial: false,
        },
      }),
      (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002',
    );
  });

  await t.test('activity worker writes a contract snapshot', async () => {
    const profile = await prisma.profile.create({
      data: { handle: 'active-user' },
    });
    const wallet = await prisma.wallet.create({
      data: {
        pubkey: 'GACTIVEWALLET111111111111111111111111111111111111111111111',
        profileId: profile.id,
        source: 'onchain',
      },
    });
    const contract = await prisma.contract.create({
      data: {
        address: 'CACTIVECONTRACT111111111111111111111111111111111111111111',
        walletId: wallet.id,
        deployerPubkey: wallet.pubkey,
        deployedAt: new Date(),
        deployTxHash: 'active-deploy-tx',
        network: 'testnet',
      },
    });
    await prisma.contractInvocation.create({
      data: {
        id: 'active-tx:0',
        contractId: contract.id,
        txHash: 'active-tx',
        ledger: 1000,
        createdAt: new Date(),
        sourceAccount: wallet.pubkey,
        function: 'hello',
        successful: true,
        readOnly: [],
        readWrite: [],
        changed: Prisma.DbNull,
        eventsContractIds: [],
      },
    });

    const res = await runActivityWorker(prisma, { network: 'testnet' } as any);
    assert.equal(res.snapshotsWritten, 1);

    const snapshot = await prisma.contractSnapshot.findFirst({
      where: { contractId: contract.id },
    });
    assert.ok(snapshot, 'ContractSnapshot row should be created');
    assert.equal(snapshot.contractId, contract.id);
    assert.equal(snapshot.txCountTotal, 1);
  });

  await t.test('pruning worker deletes old rows', async () => {
    const profile = await prisma.profile.create({
      data: { handle: 'prune-user' },
    });
    const wallet = await prisma.wallet.create({
      data: {
        pubkey: 'GPRUNEWALLET1111111111111111111111111111111111111111111111',
        profileId: profile.id,
        source: 'onchain',
      },
    });
    const contract = await prisma.contract.create({
      data: {
        address: 'CPRUNECONTRACT1111111111111111111111111111111111111111111',
        walletId: wallet.id,
        deployerPubkey: wallet.pubkey,
        deployedAt: new Date(),
        deployTxHash: 'prune-deploy-tx',
        network: 'testnet',
      },
    });

    const oldDate = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000); // 100 days old
    const recentDate = new Date(); // now

    // Create old and recent operations
    await prisma.operation.create({
      data: {
        id: 'old-op',
        walletId: wallet.id,
        type: 'invoke_host_function',
        createdAt: oldDate,
      },
    });
    await prisma.operation.create({
      data: {
        id: 'recent-op',
        walletId: wallet.id,
        type: 'invoke_host_function',
        createdAt: recentDate,
      },
    });

    // Create old and recent snapshots
    const oldSnapshot = await prisma.contractSnapshot.create({
      data: {
        contractId: contract.id,
        capturedAt: oldDate,
      },
    });
    const recentSnapshot = await prisma.contractSnapshot.create({
      data: {
        contractId: contract.id,
        capturedAt: recentDate,
      },
    });

    const pruneConfig = {
      operationsRetentionDays: 90,
      snapshotsRetentionDays: 30,
      invocationsMaxPerContract: 1000,
    } as any;

    const res = await runPruningWorker(prisma, pruneConfig);
    assert.equal(res.opsPruned, 1);
    assert.equal(res.snapshotsPruned, 1);

    const oldOpRow = await prisma.operation.findUnique({ where: { id: 'old-op' } });
    assert.equal(oldOpRow, null, 'Old operation must be pruned');

    const recentOpRow = await prisma.operation.findUnique({ where: { id: 'recent-op' } });
    assert.ok(recentOpRow, 'Recent operation must remain');

    const oldSnapRow = await prisma.contractSnapshot.findUnique({ where: { id: oldSnapshot.id } });
    assert.equal(oldSnapRow, null, 'Old snapshot must be pruned');

    const recentSnapRow = await prisma.contractSnapshot.findUnique({
      where: { id: recentSnapshot.id },
    });
    assert.ok(recentSnapRow, 'Recent snapshot must remain');
  });

  await t.test('two concurrent ticks: exactly one runs its workers', async () => {
    // Two clients with one connection each, as two indexer processes have.
    const client = () =>
      new PrismaClient({
        datasources: { db: { url: singleConnectionUrl(dbUrl!) } },
        log: ['error'],
      });
    const clients = [client(), client()] as const;
    let ran = 0;
    let finishFirst!: () => void;
    const held = new Promise<void>((resolve) => (finishFirst = resolve));
    let started!: () => void;
    const firstStarted = new Promise<void>((resolve) => (started = resolve));
    try {
      const first = withTickLock(advisoryLock(clients[0]), async () => {
        ran += 1;
        started();
        await held;
      });
      await firstStarted;
      const second = await withTickLock(advisoryLock(clients[1]), async () => {
        ran += 1;
      });
      finishFirst();
      assert.deepEqual(second, { skipped: true });
      assert.equal((await first).skipped, false);
      assert.equal(ran, 1);

      // Released afterwards, so the next tick runs.
      const third = await withTickLock(advisoryLock(clients[1]), async () => {
        ran += 1;
      });
      assert.equal(third.skipped, false);
      assert.equal(ran, 2);
    } finally {
      finishFirst();
      await Promise.all(clients.map((c) => c.$disconnect()));
    }
  });
});
