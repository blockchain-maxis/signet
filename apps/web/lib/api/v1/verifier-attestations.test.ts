import assert from 'node:assert/strict';
import { test } from 'node:test';

import { GET } from '../../../app/api/v1/verifiers/[handle]/attestations/route.ts';
import { encodeCursor, V1Error } from './http.ts';
import {
  getV1VerifierAttestations,
  parseAttestationsCursor,
  type AttestationHistoryRow,
  type V1Verifier,
  type VerifierAttestationsDeps,
} from './verifier-attestations.ts';

const REGISTRY = `C${'A'.repeat(55)}`;
const ALICE = `G${'A'.repeat(55)}`;
const verifier: V1Verifier = {
  address: ALICE,
  handle: 'alice',
  registeredLedger: 7,
  suspended: false,
};

const row = (n: number, over: Partial<AttestationHistoryRow> = {}): AttestationHistoryRow => ({
  id: `tx${n}:0`,
  wasmHash: 'ab'.repeat(32),
  method: 'sep58_rebuild',
  result: 'verified',
  reason: 0,
  sourceUri: '',
  sourceSha256: null,
  buildImage: '',
  ledger: n,
  txHash: `tx${n}`,
  createdAt: new Date(n * 1_000),
  supersededAt: null,
  revokedAt: null,
  revokeTxHash: null,
  ...over,
});

/** Rows ordered and cut as the SQL does. */
function deps(
  rows: AttestationHistoryRow[],
  over: VerifierAttestationsDeps = {},
): VerifierAttestationsDeps {
  const newestFirst = (a: AttestationHistoryRow, b: AttestationHistoryRow) =>
    b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1);
  return {
    registry: { contractId: REGISTRY, network: 'testnet', rpcUrl: 'x' },
    db: {
      verifierAddresses: async (registry, handle) =>
        registry === REGISTRY && handle === 'alice' ? [ALICE] : [],
      attestations: async ({ before, take }) =>
        [...rows]
          .sort(newestFirst)
          .filter(
            (r) =>
              !before ||
              r.createdAt < before.createdAt ||
              (r.createdAt.getTime() === before.createdAt.getTime() && r.id < before.id),
          )
          .slice(0, take),
    },
    getVerifier: async (address) => (address === ALICE ? verifier : null),
    resolveHandle: async () => ({ status: 'unbound' }),
    ...over,
  };
}

const refusedAs = (code: string, details?: object) => (err: unknown) => {
  assert.ok(err instanceof V1Error);
  assert.equal(err.code, code);
  if (details) assert.deepEqual(err.details, details);
  return true;
};

test('three pages come in a stable order, even within one second', async () => {
  const at = new Date(5_000);
  const rows = [row(1), row(2, { createdAt: at }), row(3, { createdAt: at }), row(4), row(9)];
  const ledgers: number[] = [];
  let cursor = null;
  let pages = 0;
  do {
    const page = await getV1VerifierAttestations('alice', { cursor, limit: 2 }, deps(rows));
    ledgers.push(...page.data.map((a) => a.ledger));
    cursor = parseAttestationsCursor(page.meta.nextCursor);
    pages++;
  } while (cursor);
  assert.equal(pages, 3);
  assert.deepEqual(ledgers, [9, 3, 2, 4, 1]);
});

test('a page that ends the list has no cursor', async () => {
  const { meta } = await getV1VerifierAttestations('alice', { limit: 2 }, deps([row(1), row(2)]));
  assert.equal(meta.nextCursor, null);
});

test('superseded and revoked rows are present and marked', async () => {
  const rows = [
    row(1, { supersededAt: new Date(2_000) }),
    row(2, {
      method: 'sep55_attestation',
      result: 'mismatch',
      reason: 200,
      revokedAt: new Date(3_000),
      revokeTxHash: 'tx3',
    }),
  ];
  const { data } = await getV1VerifierAttestations('alice', {}, deps(rows));
  assert.deepEqual(
    data.map((a) => [a.method, a.result, a.tx, a.supersededAt, a.revokedAt, a.revokeTx]),
    [
      ['Sep55Attestation', 'Mismatch', 'tx2', null, '1970-01-01T00:00:03.000Z', 'tx3'],
      ['Sep58Rebuild', 'Verified', 'tx1', '1970-01-01T00:00:02.000Z', null, null],
    ],
  );
  assert.equal(data[0]!.reason?.code, 200);
  assert.equal(data[1]!.reason, null);
});

test('a suspended verifier says so and keeps its record', async () => {
  const suspended = { ...verifier, suspended: true };
  const { data, meta } = await getV1VerifierAttestations(
    'alice',
    {},
    deps([row(1)], { getVerifier: async () => suspended }),
  );
  assert.deepEqual(meta.verifier, suspended);
  assert.equal(data.length, 1);
});

test('a registration the indexer has not seen is found through the handle', async () => {
  const known = deps([]);
  const { meta } = await getV1VerifierAttestations(
    'alice',
    {},
    {
      ...known,
      db: { ...known.db!, verifierAddresses: async () => [] },
      resolveHandle: async () => ({ status: 'bound', wallet: ALICE }),
    },
  );
  assert.equal(meta.verifier.address, ALICE);
});

test('a handle that is not a verifier, or is no longer, is a 404', async () => {
  const notOne = refusedAs('not_found', { reason: 'not_a_verifier' });
  await assert.rejects(getV1VerifierAttestations('bob', {}, deps([])), notOne);
  const moved = deps([], { getVerifier: async () => ({ ...verifier, handle: 'alice2' }) });
  await assert.rejects(getV1VerifierAttestations('alice', {}, moved), notOne);
});

test('what cannot be read is a 503, never an empty list', async () => {
  const broken = () => Promise.reject(new Error('down'));
  const base = deps([]);
  for (const over of [
    { db: undefined },
    { registry: null },
    { getVerifier: broken },
    { db: { ...base.db!, attestations: broken } },
    { db: { ...base.db!, verifierAddresses: broken } },
    {
      db: { ...base.db!, verifierAddresses: async () => [] },
      resolveHandle: async () => ({ status: 'error' as const }),
    },
  ] as VerifierAttestationsDeps[]) {
    await assert.rejects(
      getV1VerifierAttestations('alice', {}, { ...base, ...over }),
      refusedAs('unavailable'),
    );
  }
});

test('the route answers 400 for a malformed cursor and a bad handle, and 503 with no database', async () => {
  const saved = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    const status = async (handle: string, query = '') => {
      const req = new Request(`http://x/api/v1/verifiers/${handle}/attestations${query}`);
      return (await GET(req, { params: Promise.resolve({ handle }) })).status;
    };
    assert.equal(await status('alice', '?cursor=nope'), 400);
    assert.equal(await status('alice', `?cursor=${encodeCursor({ offset: 5 })}`), 400);
    assert.equal(await status('alice', '?limit=101'), 400);
    assert.equal(await status('not a handle'), 400);
    assert.equal(await status('alice'), 503);
  } finally {
    if (saved !== undefined) process.env.DATABASE_URL = saved;
  }
});
