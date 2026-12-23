import { test } from 'node:test';
import assert from 'node:assert/strict';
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

function fakeStore(initial: StoredAttestationRow[] = []) {
  const verifiers = new Map<string, VerifierRecord>();
  const rows = new Map<string, StoredAttestationRow>(
    initial.map((r) => [r.id, { ...r }]),
  );

  const store: BackfillAttestationsStore = {
    upsertVerifier: async (v) => {
      verifiers.set(v.address, v);
    },
    findAttestationsForHash: async (hash) =>
      [...rows.values()].filter((r) => r.wasmHash === hash),
    insertAttestation: async (row) => {
      rows.set(row.id, { ...row });
    },
    markRevoked: async (id, revokedAt) => {
      const existing = rows.get(id);
      if (existing) existing.revokedAt = revokedAt;
    },
    listKnownWasmHashes: async () =>
      [...new Set([...rows.values()].map((r) => r.wasmHash))],
  };

  return { store, verifiers, rows };
}

test('state mode upserts two verifiers, inserts missing records, skips event-sourced row on same ledger, and marks removed rows', async () => {
  const hash = 'aa'.repeat(32);
  const eventRow: StoredAttestationRow = {
    id: 'tx:abc:GV1:Sep58Rebuild',
    wasmHash: hash,
    verifier: 'GV1',
    method: 'Sep58Rebuild',
    verdict: 'Verified',
    reason: 0,
    sourceUri: 'github:org/repo',
    ledger: 100,
    txHash: 'abc',
    revokedAt: null,
  };
  const removedRow: StoredAttestationRow = {
    id: 'tx:old:GV_OLD:Sep58Rebuild',
    wasmHash: hash,
    verifier: 'GV_OLD',
    method: 'Sep58Rebuild',
    verdict: 'Verified',
    reason: 0,
    sourceUri: 'github:org/repo',
    ledger: 50,
    txHash: 'old',
    revokedAt: null,
  };
  const { store, verifiers, rows } = fakeStore([eventRow, removedRow]);

  const onChain: AttestationRecord[] = [
    {
      wasmHash: hash,
      verifier: 'GV1',
      method: 'Sep58Rebuild',
      verdict: 'Verified',
      reason: 0,
      sourceUri: 'github:org/repo',
      ledger: 100,
    },
    {
      wasmHash: hash,
      verifier: 'GV1',
      method: 'Sep55Attestation',
      verdict: 'Verified',
      reason: 0,
      sourceUri: 'github:org/repo',
      ledger: 101,
    },
    {
      wasmHash: hash,
      verifier: 'GV2',
      method: 'Sep58Rebuild',
      verdict: 'Mismatch',
      reason: 205,
      sourceUri: 'github:org/repo',
      ledger: 102,
    },
  ];

  const rpc: BackfillAttestationsRpc = {
    listVerifiers: async () => [{ address: 'GV1' }, { address: 'GV2' }],
    listAttestations: async () => onChain,
    getOldestRetainedLedger: async () => 1,
    replayEventsFromLedger: async () => [],
  };

  const now = new Date('2026-12-22T12:00:00Z');
  const result = await runFromState({ store, rpc, hashes: [hash], now: () => now });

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
  const stateId = stateRowId(onChain[1]!);
  assert.equal(rows.get(stateId)?.txHash, null);
  // Removed row marked revoked.
  assert.deepEqual(rows.get(removedRow.id)?.revokedAt, now);
});

test('--from-ledger below RPC oldest retained ledger exits 1 with both numbers', async () => {
  const { store } = fakeStore();
  const rpc: BackfillAttestationsRpc = {
    listVerifiers: async () => [],
    listAttestations: async () => [],
    getOldestRetainedLedger: async () => 50_000,
    replayEventsFromLedger: async () => {
      throw new Error('should not be called');
    },
  };

  const result = await runFromLedger({ store, rpc, fromLedger: 12_345 });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.exitCode, 1);
    assert.match(result.error, /12345/);
    assert.match(result.error, /50000/);
    assert.match(result.error, /INDEXER_RPC_URL/);
  }
});

test('parseBackfillArgs parses flags cleanly', () => {
  const p = parseBackfillArgs([
    '--from-state',
    '--hash',
    'AABB',
    '--hashes-from-db',
  ]);
  assert.equal(p.mode, 'from-state');
  assert.deepEqual(p.hashes, ['aabb']);
  assert.equal(p.hashesFromDb, true);
});
