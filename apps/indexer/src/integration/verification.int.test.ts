import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PrismaClient } from '@signet/db';
import { nativeToScVal, StrKey, xdr, type rpc } from '@stellar/stellar-sdk';
import type { IndexerConfig } from '../config.js';
import { runVerificationWorker, type VerificationStore } from '../workers/verification.js';

const dbUrl = process.env.INDEXER_TEST_DATABASE_URL;

// Its own registry id, so it can run beside the other suites on one database.
const REGISTRY = StrKey.encodeContract(Buffer.alloc(32, 0x5a));
const VERIFIER = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 0x5b));
const HASH = '5c'.repeat(32);

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const variant = (name: string) => xdr.ScVal.scvVec([sym(name)]);
const verifier = nativeToScVal(VERIFIER, { type: 'address' });
const hash = xdr.ScVal.scvBytes(Buffer.from(HASH, 'hex'));

function attested(result: string, reason: number) {
  const fields = {
    build_image: xdr.ScVal.scvString('img'),
    bundle_hash: xdr.ScVal.scvVoid(),
    method: variant('Sep58Rebuild'),
    reason: xdr.ScVal.scvU32(reason),
    result: variant(result),
    source_sha256: xdr.ScVal.scvVoid(),
    source_uri: xdr.ScVal.scvString(''),
    wasm_hash: hash,
  };
  const entries = Object.entries(fields);
  return {
    topic: [sym('attested'), hash, verifier],
    value: xdr.ScVal.scvMap(entries.map(([k, val]) => new xdr.ScMapEntry({ key: sym(k), val }))),
  };
}

test('the verification worker with a real migrated Postgres', { skip: !dbUrl }, async (t) => {
  const prisma = new PrismaClient({ datasources: { db: { url: dbUrl } }, log: ['error'] });
  const mine = { where: { registryContractId: REGISTRY } };
  const wipe = async () => {
    await prisma.verificationAttestation.deleteMany(mine);
    await prisma.verifier.deleteMany(mine);
    await prisma.indexerCursor.deleteMany({ where: { id: 'verification' } });
  };
  t.before(wipe);
  t.after(async () => {
    await wipe();
    await prisma.$disconnect();
  });

  await t.test('attest, re-attest and revoke over three ticks leave the history', async () => {
    const config = {
      network: 'testnet',
      attestationRegistryId: REGISTRY,
      eventWindowLedgers: 8_000,
    } as IndexerConfig;
    const script = [
      [
        {
          topic: [sym('verifier_registered'), verifier],
          value: xdr.ScVal.scvString('alice'),
        },
        attested('Verified', 0),
      ],
      [attested('Mismatch', 11)],
      [{ topic: [sym('revoked'), hash, verifier], value: variant('Sep58Rebuild') }],
    ];
    const events: rpc.Api.EventResponse[] = [];
    for (const [tick, added] of script.entries()) {
      const ledger = (tick + 1) * 10;
      events.push(
        ...added.map(
          (raw, index) =>
            ({
              ...raw,
              id: `${ledger}-000000000${index}`,
              ledger,
              txHash: `it-${ledger}`,
              ledgerClosedAt: new Date(ledger * 5_000).toISOString(),
            }) as unknown as rpc.Api.EventResponse,
        ),
      );
      const server = {
        getLatestLedger: async () => ({ sequence: ledger + 5 }) as rpc.Api.GetLatestLedgerResponse,
        // Every event so far, each tick: replayed ones must change nothing.
        getEvents: async () =>
          ({ events, latestLedger: ledger + 5 }) as unknown as rpc.Api.GetEventsResponse,
      };
      await runVerificationWorker(server, config, prisma as unknown as VerificationStore);
    }

    const rows = await prisma.verificationAttestation.findMany({
      ...mine,
      orderBy: { ledger: 'asc' },
    });
    assert.deepEqual(
      rows.map((r) => [
        r.id,
        r.handle,
        r.result,
        r.supersededAt?.getTime() ?? null,
        r.revokedAt?.getTime() ?? null,
        r.revokeTxHash,
      ]),
      [
        ['it-10:1', 'alice', 'verified', 100_000, null, null],
        ['it-20:0', 'alice', 'mismatch', null, 150_000, 'it-30'],
      ],
    );
    assert.equal(await prisma.verifier.count(mine), 1);
  });

  await t.test('the database refuses a method or result outside the known ones', async () => {
    const row = {
      id: 'it-check',
      registryContractId: REGISTRY,
      wasmHash: HASH,
      verifier: VERIFIER,
      handle: 'alice',
      method: 'sep58_rebuild',
      result: 'verified',
      reason: 0,
      sourceUri: '',
      buildImage: '',
      ledger: 1,
      txHash: null,
      createdAt: new Date(0),
    };
    for (const wrong of [{ method: 'sep58' }, { result: 'Verified' }]) {
      await assert.rejects(
        prisma.verificationAttestation.create({ data: { ...row, ...wrong } }),
        /verification_attestation_(method|result)_check/,
      );
    }
  });
});
