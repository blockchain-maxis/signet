import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Buffer } from 'buffer';

import {
  createOnChainSource,
  onChainConfigFromEnv,
  type AttestedEvent,
  type OnChainSourceDeps,
  type RegistryReader,
} from './onchain-source.ts';
import { getVerification } from './verify.ts';

const HASH = 'ab'.repeat(32);
const config = { contractId: `C${'A'.repeat(55)}`, network: 'testnet' as const, rpcUrl: 'x' };
const address = (n: number) => `G${String(n).padStart(55, 'A')}`;

function record(n: number, method = 'Sep58Rebuild', ledger = 100, over: object = {}) {
  return {
    verifier: address(n),
    handle: `v${n}`,
    ledger,
    attestation: {
      wasm_hash: Buffer.from(HASH, 'hex'),
      method: { tag: method },
      result: { tag: 'Verified' },
      reason: 0,
      source_uri: 'github:o/r',
      source_sha256: undefined,
      build_image: '',
      bundle_hash: undefined,
      ...over,
    },
  };
}

function setup(records: unknown[], events: AttestedEvent[] = [], deps: OnChainSourceDeps = {}) {
  let reads = 0;
  const reader: RegistryReader = {
    async get() {
      reads++;
      return records;
    },
    async listVerifiers(start, limit) {
      return Array.from({ length: 16 }, (_, i) => ({
        verifier: address(i),
        handle: `v${i}`,
      })).slice(start, start + limit);
    },
    async attestedEvents() {
      return events;
    },
  };
  const source = createOnChainSource(config, {
    reader,
    resolveHandle: async (h) => ({ status: 'bound', wallet: address(Number(h.slice(1))) }),
    log: () => {},
    ...deps,
  });
  return { source, reads: () => reads };
}

const signal = new AbortController().signal;

test('no record, one record and sixteen verifiers', async () => {
  for (const count of [0, 1, 16]) {
    const { source } = setup(Array.from({ length: count }, (_, i) => record(i)));
    assert.equal((await source.forWasm(HASH, signal)).length, count);
    assert.equal((await source.verifiers()).length, 16);
  }
});

test('two methods from one verifier each get their own tx', async () => {
  const event = (method: string, ledger: number, txHash: string) => ({
    verifier: address(1),
    method,
    ledger,
    txHash,
    closedAt: '2026-12-01T00:00:00Z',
  });
  const { source } = setup(
    [record(1, 'Sep58Rebuild', 100), record(1, 'Sep55Attestation', 101)],
    [event('Sep58Rebuild', 100, 'aa'), event('Sep55Attestation', 101, 'bb')],
  );
  const records = await source.forWasm(HASH, signal);
  assert.deepEqual(
    records.map((r) => r.tx),
    ['aa', 'bb'],
  );
});

test('a record older than the event window has no tx', async () => {
  const [only] = await setup([record(1)]).source.forWasm(HASH, signal);
  assert.equal(only!.tx, null);
  assert.equal(only!.processedAt, '');
});

test('a malformed record is dropped', async () => {
  const bad = [
    record(2, 'Sep99'),
    record(3, 'Sep58Rebuild', 100, { reason: 201 }),
    record(4, 'Sep58Rebuild', 100, { wasm_hash: Buffer.alloc(32) }),
    null,
  ];
  const records = await setup([record(1), ...bad]).source.forWasm(HASH, signal);
  assert.equal(records.length, 1);
});

test('a released handle is marked', async () => {
  const { source } = setup([record(1)], [], {
    resolveHandle: async () => ({ status: 'unbound' }),
  });
  const [only] = await source.forWasm(HASH, signal);
  assert.equal((only!.verifier as { handleBound?: boolean }).handleBound, false);
});

test('a failed read is a failure, not an empty list', async () => {
  const { source } = setup([], [], {
    reader: {
      async get() {
        throw new Error('A registry entry is archived');
      },
      listVerifiers: async () => [],
      attestedEvents: async () => [],
    },
  });
  const result = await getVerification(HASH, { sources: [source] });
  assert.equal(result.ok, false);
});

test('registered verifiers are what was queried', async () => {
  const { source } = setup([record(1)]);
  const result = await getVerification(HASH, { sources: [source] });
  assert.equal(result.data.queriedVerifiers.length, 16);
  assert.equal(result.data.status, 'verified');
});

test('concurrent and repeat calls make one read', async () => {
  let time = 0;
  const { source, reads } = setup([record(1)], [], { now: () => time });
  await Promise.all([source.forWasm(HASH, signal), source.forWasm(HASH, signal)]);
  await source.forWasm(HASH, signal);
  assert.equal(reads(), 1);
  time = 61_000;
  await source.forWasm(HASH, signal);
  assert.equal(reads(), 2);
});

test('no registry id means no source', () => {
  assert.equal(onChainConfigFromEnv({}), null);
  assert.equal(
    onChainConfigFromEnv({ NEXT_PUBLIC_ATTESTATION_REGISTRY_ID: 'C1' })?.contractId,
    'C1',
  );
});
