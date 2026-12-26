import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Buffer } from 'buffer';

import {
  createIndexedEvents,
  indexedEventsFromEnv,
  type AttestationTable,
  type IndexedAttestation,
} from './db-source.ts';
import { createOnChainSource, type AttestedEvent } from './onchain-source.ts';

const HASH = 'ab'.repeat(32);
const REGISTRY = `C${'A'.repeat(55)}`;
const ALICE = `G${'A'.repeat(55)}`;

interface Row extends IndexedAttestation {
  registryContractId: string;
  wasmHash: string;
  supersededAt: Date | null;
  revokedAt: Date | null;
}
const row = (over: Partial<Row> = {}): Row => ({
  registryContractId: REGISTRY,
  wasmHash: HASH,
  verifier: ALICE,
  method: 'sep58_rebuild',
  ledger: 100,
  txHash: 'aa',
  createdAt: new Date('2026-12-01T00:00:00Z'),
  supersededAt: null,
  revokedAt: null,
  ...over,
});

/** A table that applies the `where` it is given, as Postgres would. */
function table(rows: Row[]): () => Promise<AttestationTable> {
  return async () => ({
    findMany: async ({ where }) =>
      rows.filter((r) => Object.entries(where).every(([k, v]) => r[k as keyof Row] === v)),
  });
}

const record = (method: string, ledger: number) => ({
  verifier: ALICE,
  handle: 'alice',
  ledger,
  attestation: {
    wasm_hash: Buffer.from(HASH, 'hex'),
    method: { tag: method },
    result: { tag: 'Verified' },
    reason: 0,
    source_uri: '',
    build_image: '',
  },
});

/** The on-chain source with `onChain` records, these rows and these RPC events. */
async function read(onChain: unknown[], rows: Row[], rpcEvents: AttestedEvent[] = []) {
  let asked = 0;
  const source = createOnChainSource(
    { contractId: REGISTRY, network: 'testnet', rpcUrl: 'x' },
    {
      reader: {
        get: async () => onChain,
        listVerifiers: async () => [],
        attestedEvents: async () => {
          asked++;
          return rpcEvents;
        },
      },
      resolveHandle: async () => ({ status: 'bound', wallet: ALICE }),
      indexedEvents: createIndexedEvents(REGISTRY, table(rows)),
    },
  );
  const records = await source.forWasm(HASH, new AbortController().signal);
  return { records, rpcCalls: asked };
}

test('a row supplies the transaction and time the RPC no longer has', async () => {
  const { records, rpcCalls } = await read([record('Sep58Rebuild', 100)], [row()]);
  assert.equal(records[0]!.tx, 'aa');
  assert.equal(records[0]!.processedAt, '2026-12-01T00:00:00.000Z');
  assert.equal(rpcCalls, 0);
});

test('a verifier with two current methods gets each its own transaction', async () => {
  const { records } = await read(
    [record('Sep58Rebuild', 100), record('Sep55Attestation', 101)],
    [row(), row({ method: 'sep55_attestation', ledger: 101, txHash: 'bb' })],
  );
  assert.deepEqual(
    records.map((r) => [r.method, r.tx]),
    [
      ['Sep58Rebuild', 'aa'],
      ['Sep55Attestation', 'bb'],
    ],
  );
});

test('superseded, revoked, other-registry and transaction-less rows give nothing', async () => {
  const at = new Date();
  const events = await createIndexedEvents(
    REGISTRY,
    table([
      row({ supersededAt: at }),
      row({ revokedAt: at }),
      row({ registryContractId: `C${'B'.repeat(55)}` }),
      row({ txHash: null }),
      row({ method: 'sep99' }),
    ]),
  )(HASH);
  assert.deepEqual(events, []);
});

test('a chain record newer than the newest row is shown, with the event from the RPC', async () => {
  const event = { verifier: ALICE, method: 'Sep58Rebuild', ledger: 120, txHash: 'cc' };
  const { records, rpcCalls } = await read(
    [record('Sep58Rebuild', 120)],
    [row()],
    [{ ...event, closedAt: '2026-12-02T00:00:00Z' }],
  );
  assert.deepEqual(
    records.map((r) => [r.ledger, r.tx]),
    [[120, 'cc']],
  );
  assert.equal(rpcCalls, 1);
});

test('a row whose record the chain no longer returns is dropped', async () => {
  assert.deepEqual((await read([], [row()])).records, []);
});

test('a database that cannot be read leaves the RPC to answer', async () => {
  const source = createOnChainSource(
    { contractId: REGISTRY, network: 'testnet', rpcUrl: 'x' },
    {
      reader: {
        get: async () => [record('Sep58Rebuild', 100)],
        listVerifiers: async () => [],
        attestedEvents: async () => [],
      },
      resolveHandle: async () => ({ status: 'bound', wallet: ALICE }),
      indexedEvents: () => Promise.reject(new Error('connection refused')),
    },
  );
  const records = await source.forWasm(HASH, new AbortController().signal);
  assert.deepEqual([records.length, records[0]!.tx], [1, null]);
});

test('without a database there is no reader', () => {
  assert.equal(indexedEventsFromEnv(REGISTRY, {}), undefined);
  assert.equal(typeof indexedEventsFromEnv(REGISTRY, { DATABASE_URL: 'x' }), 'function');
});
