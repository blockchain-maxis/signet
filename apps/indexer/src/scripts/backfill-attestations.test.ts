import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Contract, nativeToScVal, StrKey, xdr, type rpc } from '@stellar/stellar-sdk';
import type { IndexerConfig } from '../config.js';
import {
  runVerificationWorker,
  type AttestationRow,
  type VerificationStore,
  type VerificationTables,
  type VerifierRow,
} from '../workers/verification.js';
import {
  parseBackfillArgs,
  runFromLedger,
  runFromState,
  stateRowId,
  type AttestationRecord,
  type BackfillAttestationsRpc,
  type BackfillAttestationsStore,
  type StoredAttestationRow,
  type VerifierRecord,
} from './backfill-attestations.ts';

function fakeStateStore(initial: StoredAttestationRow[] = []) {
  const verifiers = new Map<string, VerifierRecord>();
  const rows = new Map<string, StoredAttestationRow>(initial.map((r) => [r.id, { ...r }]));

  const store: BackfillAttestationsStore = {
    upsertVerifier: async (v) => {
      verifiers.set(v.address, v);
    },
    findAttestationsForHash: async (hash) => [...rows.values()].filter((r) => r.wasmHash === hash),
    insertAttestation: async (row) => {
      rows.set(row.id, { ...row });
    },
    markRevoked: async (id, revokedAt) => {
      const existing = rows.get(id);
      if (existing) existing.revokedAt = revokedAt;
    },
    listKnownWasmHashes: async () => [...new Set([...rows.values()].map((r) => r.wasmHash))],
  };

  return { store, verifiers, rows };
}

/** In-memory VerificationStore matching #1219's `verification.test.ts` semantics. */
function fakeVerificationStore() {
  const attestations = new Map<
    string,
    AttestationRow & { supersededAt: Date | null; revokedAt: Date | null; revokeTxHash: string | null }
  >();
  const verifiers = new Map<string, VerifierRow>();
  const cursors = new Map<string, number>();

  const matches = (
    row: AttestationRow & { supersededAt: Date | null; revokedAt: Date | null; revokeTxHash: string | null },
    where: Record<string, unknown>,
  ) =>
    row.registryContractId === where.registryContractId &&
    row.wasmHash === where.wasmHash &&
    row.verifier === where.verifier &&
    row.method === where.method &&
    (!where.id || row.id !== (where.id as { not: string }).not) &&
    (!where.ledger || row.ledger <= (where.ledger as { lte: number }).lte) &&
    (where.supersededAt !== null || row.supersededAt === null) &&
    (where.revokedAt !== null || row.revokedAt === null) &&
    (!where.revokeTxHash || row.revokeTxHash === where.revokeTxHash);

  const tables: VerificationTables = {
    verificationAttestation: {
      async createMany({ data }) {
        let count = 0;
        for (const r of data) {
          if (attestations.has(r.id)) continue;
          attestations.set(r.id, { ...r, supersededAt: null, revokedAt: null, revokeTxHash: null });
          count++;
        }
        return { count };
      },
      async updateMany({ where, data }) {
        let count = 0;
        for (const row of attestations.values()) {
          if (matches(row, where as unknown as Record<string, unknown>)) {
            Object.assign(row, data);
            count++;
          }
        }
        return { count };
      },
      async findFirst({ where }) {
        for (const row of attestations.values()) {
          if (matches(row, where as unknown as Record<string, unknown>)) return row;
        }
        return null;
      },
    },
    verifier: {
      async findUnique({ where }) {
        const key = `${where.registryContractId_address.registryContractId}:${where.registryContractId_address.address}`;
        const v = verifiers.get(key);
        return v ? { handle: v.handle } : null;
      },
      async upsert({ where, update, create }) {
        const key = `${where.registryContractId_address.registryContractId}:${where.registryContractId_address.address}`;
        const existing = verifiers.get(key);
        if (existing) {
          Object.assign(existing, update);
        } else {
          verifiers.set(key, { ...create });
        }
      },
    },
  };

  const store: VerificationStore = {
    ...tables,
    async $transaction(fn) {
      return fn(tables);
    },
    indexerCursor: {
      async findUnique({ where }) {
        const lastLedger = cursors.get(where.id);
        return lastLedger !== undefined ? { lastLedger } : null;
      },
      async upsert({ where, update, create }) {
        cursors.set(where.id, cursors.has(where.id) ? update.lastLedger : create.lastLedger);
      },
    },
  };

  return { store, attestations, verifiers };
}

test('state mode upserts two verifiers, inserts missing records, skips event-sourced row on same ledger, and marks removed rows', async () => {
  const hash = 'aa'.repeat(32);
  const eventRow: StoredAttestationRow = {
    id: 'txabc:0',
    wasmHash: hash,
    verifier: 'GV1',
    handle: 'v1',
    method: 'sep58_rebuild',
    result: 'verified',
    reason: 0,
    sourceUri: 'github:org/repo',
    buildImage: 'docker.io/stellar/stellar-cli@sha256:1',
    ledger: 100,
    txHash: 'abc',
    revokedAt: null,
  };
  const removedRow: StoredAttestationRow = {
    id: 'txold:0',
    wasmHash: hash,
    verifier: 'GV_OLD',
    handle: 'old',
    method: 'sep58_rebuild',
    result: 'verified',
    reason: 0,
    sourceUri: 'github:org/repo',
    buildImage: '',
    ledger: 50,
    txHash: 'old',
    revokedAt: null,
  };
  const { store, verifiers, rows } = fakeStateStore([eventRow, removedRow]);

  const onChain: AttestationRecord[] = [
    {
      wasmHash: hash,
      verifier: 'GV1',
      handle: 'v1',
      method: 'Sep58Rebuild',
      result: 'Verified',
      reason: 0,
      sourceUri: 'github:org/repo',
      buildImage: 'docker.io/stellar/stellar-cli@sha256:1',
      ledger: 100,
    },
    {
      wasmHash: hash,
      verifier: 'GV1',
      handle: 'v1',
      method: 'Sep55Attestation',
      result: 'Verified',
      reason: 0,
      sourceUri: 'github:org/repo',
      buildImage: '',
      ledger: 101,
    },
    {
      wasmHash: hash,
      verifier: 'GV2',
      handle: 'v2',
      method: 'Sep58Rebuild',
      result: 'Mismatch',
      reason: 205,
      sourceUri: 'github:org/repo',
      buildImage: '',
      ledger: 102,
    },
  ];

  const rpcClient: Pick<BackfillAttestationsRpc, 'listVerifiers' | 'listAttestations'> = {
    listVerifiers: async () => [
      { address: 'GV1', handle: 'v1', registeredLedger: 10, suspended: false },
      { address: 'GV2', handle: 'v2', registeredLedger: 11, suspended: false },
    ],
    listAttestations: async () => onChain,
  };

  const now = new Date('2026-12-22T12:00:00Z');
  const result = await runFromState({ store, rpc: rpcClient, hashes: [hash], now: () => now });

  assert.deepEqual(result, {
    verifiersUpserted: 2,
    inserted: 2,
    skippedEventSourced: 1,
    revoked: 1,
  });
  assert.equal(verifiers.size, 2);
  // Event-sourced row kept untouched with its txHash.
  assert.equal(rows.get(eventRow.id)?.txHash, 'abc');
  assert.equal(rows.get(eventRow.id)?.revokedAt, null);
  // State-sourced row inserted with state: prefix and null txHash.
  const stateId = stateRowId({
    wasmHash: hash,
    verifier: 'GV1',
    method: 'sep55_attestation',
    ledger: 101,
  });
  assert.equal(rows.get(stateId)?.txHash, null);
  // Removed row marked revoked.
  assert.deepEqual(rows.get(removedRow.id)?.revokedAt, now);
});

test('--from-ledger below RPC oldest retained ledger exits 1 with both numbers', async () => {
  const { store } = fakeVerificationStore();
  const result = await runFromLedger({
    verificationStore: store,
    registryContractId: StrKey.encodeContract(Buffer.alloc(32, 1)),
    verifierReader: { getVerifier: async () => null },
    rpc: {
      getOldestRetainedLedger: async () => 50_000,
      getEventsFromLedger: async () => {
        throw new Error('should not be called');
      },
    },
    fromLedger: 12_345,
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.exitCode, 1);
    assert.match(result.error, /12345/);
    assert.match(result.error, /50000/);
    assert.match(result.error, /INDEXER_RPC_URL/);
  }
});

test('event mode writes the exact same rows as #1219 verification worker for the same events', async () => {
  const registry = StrKey.encodeContract(Buffer.alloc(32, 1));
  const alice = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 3));
  const hash = 'ab'.repeat(32);

  const sym = (s: string) => xdr.ScVal.scvSymbol(s);
  const addr = (a: string) => nativeToScVal(a, { type: 'address' });
  const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, 'hex'));
  const variant = (name: string) => xdr.ScVal.scvVec([sym(name)]);

  const makeEvent = (ledger: number, topic: xdr.ScVal[], value: xdr.ScVal): rpc.Api.EventResponse =>
    ({
      id: `${String(ledger).padStart(19, '0')}-0000000002`,
      ledger,
      txHash: `tx${ledger}`,
      ledgerClosedAt: new Date(ledger * 5_000).toISOString(),
      contractId: new Contract(registry),
      topic,
      value,
    }) as unknown as rpc.Api.EventResponse;

  const events: rpc.Api.EventResponse[] = [
    makeEvent(100, [sym('verifier_registered'), addr(alice)], xdr.ScVal.scvString('alice')),
    makeEvent(
      101,
      [sym('attested'), bytes(hash), addr(alice)],
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: sym('build_image'), val: xdr.ScVal.scvString('img') }),
        new xdr.ScMapEntry({ key: sym('bundle_hash'), val: xdr.ScVal.scvVoid() }),
        new xdr.ScMapEntry({ key: sym('method'), val: variant('Sep58Rebuild') }),
        new xdr.ScMapEntry({ key: sym('reason'), val: xdr.ScVal.scvU32(0) }),
        new xdr.ScMapEntry({ key: sym('result'), val: variant('Verified') }),
        new xdr.ScMapEntry({ key: sym('source_sha256'), val: bytes('cd'.repeat(32)) }),
        new xdr.ScMapEntry({ key: sym('source_uri'), val: xdr.ScVal.scvString('https://example.org/s.tgz') }),
        new xdr.ScMapEntry({ key: sym('wasm_hash'), val: bytes(hash) }),
      ]),
    ),
    makeEvent(102, [sym('revoked'), bytes(hash), addr(alice)], variant('Sep58Rebuild')),
  ];

  // 1. Run #1219's verification worker
  const workerMem = fakeVerificationStore();
  await runVerificationWorker(
    {
      getLatestLedger: async () => ({ sequence: 105 }) as rpc.Api.GetLatestLedgerResponse,
      getEvents: async () => ({ events, latestLedger: 105 }) as unknown as rpc.Api.GetEventsResponse,
    },
    { network: 'testnet', attestationRegistryId: registry, eventWindowLedgers: 100 } as IndexerConfig,
    workerMem.store,
    { reader: { getVerifier: async () => null } },
  );

  // 2. Run #1232's --from-ledger backfill
  const backfillMem = fakeVerificationStore();
  const res = await runFromLedger({
    verificationStore: backfillMem.store,
    registryContractId: registry,
    verifierReader: { getVerifier: async () => null },
    rpc: {
      getOldestRetainedLedger: async () => 50,
      getEventsFromLedger: async () => events,
    },
    fromLedger: 100,
  });

  assert.deepEqual(res, { ok: true, replayed: 3 });
  assert.deepEqual(backfillMem.verifiers, workerMem.verifiers);
  assert.deepEqual(backfillMem.attestations, workerMem.attestations);
});

test('parseBackfillArgs parses flags cleanly', () => {
  const p = parseBackfillArgs(['--from-state', '--hash', 'AABB', '--hashes-from-db']);
  assert.equal(p.mode, 'from-state');
  assert.deepEqual(p.hashes, ['aabb']);
  assert.equal(p.hashesFromDb, true);
});
