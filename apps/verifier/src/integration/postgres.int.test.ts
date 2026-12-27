import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { PrismaClient } from '@signet/db';
import { PostgresJobStore } from '../queue/postgres.js';
import { runIndexerFeed } from '../feeds/indexer.js';

const dbUrl = process.env.VERIFIER_TEST_DATABASE_URL;
const shouldRun = Boolean(dbUrl);

test('Verifier PostgresJobStore & indexer feed integration', { skip: !shouldRun }, async (t) => {
  const prisma = new PrismaClient({
    datasources: { db: { url: dbUrl } },
    log: ['error'],
  });

  async function wipe() {
    await prisma.verificationJob.deleteMany();
    await prisma.contract.deleteMany();
    await prisma.wallet.deleteMany();
    await prisma.profile.deleteMany();
  }

  t.before(async () => {
    try {
      execSync('pnpm db:deploy', {
        env: { ...process.env, DATABASE_URL: dbUrl },
        stdio: 'ignore',
      });
    } catch {
      // Migrations may already be deployed in CI.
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

  const store = new PostgresJobStore(prisma);

  await t.test('two concurrent claim calls get different jobs', async () => {
    const now = Date.now();
    await store.enqueue({ wasmHash: 'a'.repeat(64), network: 'testnet', kind: 'auto' }, now - 2000);
    await store.enqueue({ wasmHash: 'b'.repeat(64), network: 'testnet', kind: 'auto' }, now - 1000);

    const [first, second] = await Promise.all([store.claim(now), store.claim(now)]);
    assert.ok(first, 'first claim returned a job');
    assert.ok(second, 'second claim returned a job');
    assert.notEqual(first.id, second.id);
    assert.equal(first.state, 'running');
    assert.equal(second.state, 'running');
    assert.equal(await store.claim(now), null);
  });

  await t.test('enqueue twice gives one row', async () => {
    const now = Date.now();
    const first = await store.enqueue(
      { wasmHash: 'c'.repeat(64), network: 'testnet', kind: 'auto' },
      now,
    );
    const second = await store.enqueue(
      { wasmHash: 'C'.repeat(64), network: 'testnet', kind: 'auto', contractId: 'C1' },
      now + 1000,
    );
    assert.equal(second.id, first.id);
    assert.equal(await prisma.verificationJob.count(), 1);
  });

  await t.test('a failed job reschedules and becomes claimable at retryAt', async () => {
    const now = Date.now();
    const job = await store.enqueue(
      { wasmHash: 'd'.repeat(64), network: 'testnet', kind: 'auto' },
      now,
    );
    const claimed = await store.claim(now);
    assert.equal(claimed?.id, job.id);

    const retryAt = now + 60_000;
    await store.fail(job.id, 'rpc timeout', retryAt);

    const stored = await store.get(job.id);
    assert.equal(stored?.state, 'queued');
    assert.equal(stored?.lastError, 'rpc timeout');
    assert.equal(stored?.nextRunAt, retryAt);

    assert.equal(await store.claim(now + 30_000), null);
    const retried = await store.claim(retryAt);
    assert.equal(retried?.id, job.id);
    assert.equal(retried?.attempts, 2);
  });

  await t.test('indexer feed enqueues each distinct wasm hash once and skips stellar_asset', async () => {
    const profile = await prisma.profile.create({
      data: { handle: 'verifier_feed_test', displayName: 'Feed Test' },
    });
    const wallet = await prisma.wallet.create({
      data: {
        profileId: profile.id,
        pubkey: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7',
      },
    });

    const hashA = '1'.repeat(64);
    const hashB = '2'.repeat(64);
    await prisma.contract.createMany({
      data: [
        {
          address: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4',
          walletId: wallet.id,
          deployerPubkey: wallet.pubkey,
          deployedAt: new Date(),
          deployTxHash: 'tx1',
          network: 'testnet',
          executableType: 'wasm',
          wasmHash: hashA,
        },
        {
          address: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
          walletId: wallet.id,
          deployerPubkey: wallet.pubkey,
          deployedAt: new Date(),
          deployTxHash: 'tx2',
          network: 'testnet',
          executableType: 'wasm',
          wasmHash: hashA,
        },
        {
          address: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFCT4',
          walletId: wallet.id,
          deployerPubkey: wallet.pubkey,
          deployedAt: new Date(),
          deployTxHash: 'tx3',
          network: 'mainnet',
          executableType: 'wasm',
          wasmHash: hashB,
        },
        {
          address: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGJ5A',
          walletId: wallet.id,
          deployerPubkey: wallet.pubkey,
          deployedAt: new Date(),
          deployTxHash: 'tx4',
          network: 'testnet',
          executableType: 'stellar_asset',
          wasmHash: null,
        },
      ],
    });

    const res = await runIndexerFeed({ db: prisma, store });
    assert.equal(res.enqueued, 2);

    const rows = await prisma.verificationJob.findMany({ orderBy: { wasmHash: 'asc' } });
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.map((r) => ({ wasmHash: r.wasmHash, network: r.network, kind: r.kind })),
      [
        { wasmHash: hashA, network: 'testnet', kind: 'auto' },
        { wasmHash: hashB, network: 'mainnet', kind: 'auto' },
      ],
    );

    // Running the feed again does not create duplicate rows.
    await runIndexerFeed({ db: prisma, store });
    assert.equal(await prisma.verificationJob.count(), 2);
  });
});
