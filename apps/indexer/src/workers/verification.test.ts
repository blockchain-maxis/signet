import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Contract, nativeToScVal, StrKey, xdr, type rpc } from '@stellar/stellar-sdk';
import { captureLogs } from '../capture-logs.ts';
import type { IndexerConfig } from '../config.ts';
import { runTick, type HeartbeatStore, type TickWorkers } from '../tick.ts';
import {
  decodeVerificationEvent,
  runVerificationWorker,
  type AttestationRow,
  type VerificationStore,
  type VerifierRow,
} from './verification.ts';

const REGISTRY = StrKey.encodeContract(Buffer.alloc(32, 1));
const OTHER_REGISTRY = StrKey.encodeContract(Buffer.alloc(32, 2));
const ALICE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 3));
const HASH = 'ab'.repeat(32);
const config = {
  network: 'testnet',
  attestationRegistryId: REGISTRY,
  eventWindowLedgers: 8_000,
} as IndexerConfig;

// ─── Events, laid out as packages/contracts/attestation-registry/src/lib.rs does ───

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const address = (a: string) => nativeToScVal(a, { type: 'address' });
const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, 'hex'));
const variant = (name: string) => xdr.ScVal.scvVec([sym(name)]);
const NONE = xdr.ScVal.scvVoid();

interface Raw {
  topic: xdr.ScVal[];
  value: xdr.ScVal;
}
const registered = (handle: string): Raw => ({
  topic: [sym('verifier_registered'), address(ALICE)],
  value: xdr.ScVal.scvString(handle),
});
const suspension = (on: boolean): Raw => ({
  topic: [sym(on ? 'verifier_suspended' : 'verifier_unsuspended'), address(ALICE)],
  value: NONE,
});
function attested(method = 'Sep58Rebuild', result = 'Verified', reason = 0): Raw {
  const fields: Record<string, xdr.ScVal> = {
    build_image: xdr.ScVal.scvString('img'),
    bundle_hash: NONE,
    method: variant(method),
    reason: xdr.ScVal.scvU32(reason),
    result: variant(result),
    source_sha256: bytes('cd'.repeat(32)),
    source_uri: xdr.ScVal.scvString('https://example.org/s.tar.gz'),
    wasm_hash: bytes(HASH),
  };
  return {
    topic: [sym('attested'), bytes(HASH), address(ALICE)],
    value: xdr.ScVal.scvMap(
      Object.entries(fields).map(([k, val]) => new xdr.ScMapEntry({ key: sym(k), val })),
    ),
  };
}
const revoked = (method = 'Sep58Rebuild'): Raw => ({
  topic: [sym('revoked'), bytes(HASH), address(ALICE)],
  value: variant(method),
});

const at = (raw: Raw, ledger: number, registry = REGISTRY): rpc.Api.EventResponse =>
  ({
    ...raw,
    id: `${String(ledger).padStart(19, '0')}-0000000002`,
    ledger,
    txHash: `tx${ledger}`,
    ledgerClosedAt: new Date(ledger * 5_000).toISOString(),
    contractId: new Contract(registry),
  }) as unknown as rpc.Api.EventResponse;

// ─── A chain that serves events and a store that keeps rows ───────────────────

function chain(events: rpc.Api.EventResponse[], latest: number) {
  const requests: rpc.Api.GetEventsRequest[] = [];
  return {
    requests,
    getLatestLedger: async () => ({ sequence: latest }) as rpc.Api.GetLatestLedgerResponse,
    getEvents: async (request: rpc.Api.GetEventsRequest) => {
      requests.push(request);
      const { startLedger, cursor, limit } = request as {
        startLedger?: number;
        cursor?: string;
        limit: number;
      };
      const from = cursor ? Number(cursor) : events.findIndex((e) => e.ledger >= startLedger!);
      const page = from < 0 ? [] : events.slice(from, from + limit);
      return {
        events: page,
        latestLedger: latest,
        cursor: String(from + page.length),
      } as unknown as rpc.Api.GetEventsResponse;
    },
  };
}

type Row = AttestationRow & {
  supersededAt: Date | null;
  revokedAt: Date | null;
  revokeTxHash: string | null;
};

function fakeStore() {
  const rows: Row[] = [];
  const verifiers = new Map<string, VerifierRow>();
  const cursors = new Map<string, number>();
  let writes = 0;
  const matches = (row: Row, where: object) =>
    Object.entries(where).every(([field, want]) => {
      const have = row[field as keyof Row];
      if (want && typeof want === 'object' && 'not' in want) return have !== want.not;
      if (want && typeof want === 'object' && 'lte' in want) {
        return (have as number) <= (want.lte as number);
      }
      return have === want;
    });
  const store: VerificationStore = {
    $transaction: (fn) => fn(store),
    verificationAttestation: {
      async createMany({ data }) {
        const fresh = data.filter((d) => !rows.some((r) => r.id === d.id));
        rows.push(
          ...fresh.map((d) => ({ ...d, supersededAt: null, revokedAt: null, revokeTxHash: null })),
        );
        writes += fresh.length;
        return { count: fresh.length };
      },
      async updateMany({ where, data }) {
        const hit = rows.filter((r) => matches(r, where));
        hit.forEach((r) => Object.assign(r, data));
        writes += hit.length;
        return { count: hit.length };
      },
      findFirst: async ({ where }) => rows.find((r) => matches(r, where)) ?? null,
    },
    verifier: {
      findUnique: async ({ where }) =>
        verifiers.get(Object.values(where.registryContractId_address).join()) ?? null,
      async upsert({ where, update, create }) {
        const key = Object.values(where.registryContractId_address).join();
        verifiers.set(key, { ...(verifiers.get(key) ?? create), ...update });
      },
    },
    indexerCursor: {
      async findUnique({ where }) {
        const lastLedger = cursors.get(where.id);
        return lastLedger === undefined ? null : { lastLedger };
      },
      upsert: async ({ where, update }) => void cursors.set(where.id, update.lastLedger),
    },
  };
  return { store, rows, verifiers, cursors, writes: () => writes };
}

const noReader = { getVerifier: async () => assert.fail('the handle is already known') };
const state = (r: Row) => (r.revokedAt ? 'revoked' : r.supersededAt ? 'superseded' : 'current');

// ─── Tests ────────────────────────────────────────────────────────────────────

test('attest, re-attest and revoke over three ticks keep the whole history', async () => {
  const db = fakeStore();
  const sep55 = () => attested('Sep55Attestation');
  const events = [at(registered('alice'), 10), at(attested(), 11), at(sep55(), 12)];
  const tick = (latest: number) =>
    runVerificationWorker(chain(events, latest), config, db.store, { reader: noReader });

  assert.deepEqual(await tick(20), { verificationEventsDecoded: 3 });
  assert.deepEqual(db.rows.map(state), ['current', 'current']);
  assert.equal(db.cursors.get('verification'), 20);

  events.push(at(attested('Sep58Rebuild', 'Mismatch', 11), 21));
  await tick(30);
  assert.deepEqual(db.rows.map(state), ['superseded', 'current', 'current']);

  events.push(at(revoked('Sep55Attestation'), 31));
  await tick(40);
  assert.deepEqual(db.rows.map(state), ['superseded', 'revoked', 'current']);
  assert.equal(db.rows[1]!.revokeTxHash, 'tx31');
  assert.deepEqual(db.rows[1]!.revokedAt, new Date(31 * 5_000));

  assert.deepEqual(db.rows[2], {
    id: 'tx21:2',
    registryContractId: REGISTRY,
    wasmHash: HASH,
    verifier: ALICE,
    handle: 'alice',
    method: 'sep58_rebuild',
    result: 'mismatch',
    reason: 11,
    sourceUri: 'https://example.org/s.tar.gz',
    sourceSha256: 'cd'.repeat(32),
    buildImage: 'img',
    bundleHash: null,
    ledger: 21,
    txHash: 'tx21',
    createdAt: new Date(21 * 5_000),
    supersededAt: null,
    revokedAt: null,
    revokeTxHash: null,
  });
});

test('replaying a window writes nothing new', async () => {
  const db = fakeStore();
  // Revoked and attested again: a careless replay would revoke the new record.
  const events = [
    at(registered('alice'), 10),
    at(attested(), 11),
    at(revoked(), 12),
    at(attested(), 13),
  ];
  const tick = () => runVerificationWorker(chain(events, 20), config, db.store);
  await tick();
  assert.deepEqual(db.rows.map(state), ['revoked', 'current']);
  const [before, writes] = [structuredClone(db.rows), db.writes()];

  db.cursors.clear();
  assert.deepEqual(await tick(), { verificationEventsDecoded: 4 });
  assert.deepEqual(db.rows, before);
  assert.equal(db.writes(), writes);
});

test('registrations and suspensions update the verifier, and keep the first registration', async () => {
  const db = fakeStore();
  const events = [at(registered('alice'), 10), at(registered('alice2'), 11)];
  const tick = async (latest: number) => {
    await runVerificationWorker(chain(events, latest), config, db.store, { reader: noReader });
    return [...db.verifiers.values()];
  };
  const row = {
    registryContractId: REGISTRY,
    address: ALICE,
    handle: 'alice2',
    registeredLedger: 10,
    registeredTxHash: 'tx10',
    suspended: false,
  };
  assert.deepEqual(await tick(20), [row]);
  events.push(at(suspension(true), 21));
  assert.deepEqual(await tick(30), [{ ...row, suspended: true }]);
  events.push(at(suspension(false), 31));
  assert.deepEqual(await tick(40), [row]);
});

test('an unseen verifier is read from the registry once', async () => {
  const db = fakeStore();
  let reads = 0;
  const reader = {
    getVerifier: async () => {
      reads++;
      return { handle: 'alice', registeredLedger: 5, suspended: false };
    },
  };
  const events = [at(attested(), 11), at(attested('OutOfBand'), 12)];
  await runVerificationWorker(chain(events, 20), config, db.store, { reader });
  assert.deepEqual(
    db.rows.map((r) => r.handle),
    ['alice', 'alice'],
  );
  assert.equal(reads, 1);
});

test('an event that does not decode or comes from another contract is skipped', async () => {
  const db = fakeStore();
  const events = [
    at(registered('alice'), 10),
    at({ topic: [sym('attested')], value: NONE }, 11),
    at(attested('Sep99Oracle'), 12),
    at(attested('Sep58Rebuild', 'Perhaps'), 13),
    at({ topic: [sym('admin_changed')], value: NONE }, 14),
    at(attested(), 15, OTHER_REGISTRY),
    at(attested(), 16),
  ];
  const { result } = await captureLogs(() =>
    runVerificationWorker(chain(events, 20), config, db.store),
  );
  assert.deepEqual(result, { verificationEventsDecoded: 2 });
  assert.deepEqual(
    db.rows.map((r) => r.ledger),
    [16],
  );
  assert.equal(db.cursors.get('verification'), 20);
  assert.equal(decodeVerificationEvent([], NONE), null);
});

test('more than one page is read, and the page cap leaves the rest to the next tick', async () => {
  const events = Array.from({ length: 450 }, (_, i) => at(registered('alice'), 10 + i));
  const all = fakeStore();
  const server = chain(events, 1_000);
  const result = await runVerificationWorker(server, config, all.store);
  assert.deepEqual(result, { verificationEventsDecoded: 450 });
  assert.equal(server.requests.length, 3);
  assert.equal(all.cursors.get('verification'), 1_000);

  const capped = fakeStore();
  await runVerificationWorker(chain(events, 1_000), config, capped.store, { maxPages: 1 });
  // Below the last ledger read, which the page may have cut short.
  assert.equal(capped.cursors.get('verification'), 208);
});

test('an unset contract id is a no-op', async () => {
  const db = fakeStore();
  const server = chain([at(attested(), 11)], 20);
  const off = { ...config, attestationRegistryId: '' };
  assert.deepEqual(await runVerificationWorker(server, off, db.store), {
    verificationEventsDecoded: 0,
  });
  assert.equal(server.requests.length, 0);
  assert.equal(db.cursors.size, 0);
});

test('an RPC that cannot be read fails the worker and leaves the cursor', async () => {
  const db = fakeStore();
  db.cursors.set('verification', 15);
  const server = {
    ...chain([], 20),
    getEvents: async () => Promise.reject(new Error('invalid request')),
  };
  await assert.rejects(runVerificationWorker(server, config, db.store), /invalid request/);
  assert.equal(db.cursors.get('verification'), 15);
});

test('a cursor behind retention logs the gap, records it and resumes at the near edge', async () => {
  const db = fakeStore();
  db.cursors.set('verification', 99);
  const events = [at(registered('alice'), 12_000), at(attested(), 12_001)];
  const beats: Parameters<HeartbeatStore['upsert']>[0][] = [];
  const none = async () => ({}) as never;
  const workers = {
    attestation: none,
    verification: () => runVerificationWorker(chain(events, 20_000), config, db.store),
    deployment: none,
    activity: none,
    operations: none,
    executableRefresh: none,
    saveCursor: none,
    heartbeat: { upsert: async (args) => void beats.push(args) },
  } satisfies TickWorkers;

  const { result: summary, lines } = await captureLogs(() => runTick(workers));
  assert.deepEqual(summary.failedWorkers, ['verification']);
  assert.deepEqual(lines.find((l) => l.message === 'verification.gap')?.fields, {
    fromLedger: 100,
    toLedger: 11_999,
  });
  const failure = beats.find((b) => b.where.worker === 'verification')!.update.lastError!;
  assert.match(failure, /100 to 11999 .*backfill:attestations/);
  assert.equal(db.rows.length, 0);

  // The next tick reads the window that is still there.
  await workers.verification();
  assert.equal(db.rows.length, 1);
  assert.equal(db.cursors.get('verification'), 20_000);
});
