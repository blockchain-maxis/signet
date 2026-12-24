import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  Client,
  SorobanDataBuilder,
  type rpc,
  xdr,
  type Attestation,
  type AttestationRecord,
  type Method,
  type Verdict,
} from './index.ts';

// Listed as objects keyed by tag, so a variant added to the contract is a type
// error here until it is covered.
const METHODS = Object.keys({
  Sep58Rebuild: 0,
  Sep55Attestation: 0,
  OutOfBand: 0,
  UpgradeCheck: 0,
} satisfies Record<Method['tag'], 0>) as Method['tag'][];
const VERDICTS = Object.keys({
  Verified: 0,
  Mismatch: 0,
  Unreproducible: 0,
  Error: 0,
  Passed: 0,
  Failed: 0,
} satisfies Record<Verdict['tag'], 0>) as Verdict['tag'][];

const VERIFIER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';
const bytes32 = (fill: number) => Buffer.alloc(32, fill);

const client = (server?: rpc.Server) =>
  new Client({
    contractId: CONTRACT_ID,
    networkPassphrase: 'Test SDF Network ; September 2015',
    rpcUrl: 'https://rpc.invalid',
    server,
  });
const { spec } = client();

const attType = spec.getFunc('attest').inputs()[1]!.type();

function attestation(overrides: Partial<Attestation> = {}): Attestation {
  return {
    wasm_hash: bytes32(1),
    method: { tag: 'Sep58Rebuild', values: undefined },
    result: { tag: 'Verified', values: undefined },
    source_uri: 'https://example.com/source.tar.gz',
    source_sha256: undefined,
    build_image: 'docker.io/stellar/stellar-cli@sha256:abc',
    reason: 0,
    bundle_hash: undefined,
    ...overrides,
  };
}

/** Through the bytes that go on the wire, as an RPC response would arrive. */
const overTheWire = (value: xdr.ScVal) => xdr.ScVal.fromXDR(value.toXDR('base64'), 'base64');

/** Encode as an `attest` argument. */
const encode = (att: Attestation) =>
  overTheWire(spec.funcArgsToScVals('attest', { verifier: VERIFIER, att })[1]!);

const decode = (value: xdr.ScVal) => spec.scValToNative<Attestation>(value, attType);

test('an attestation survives the trip for every method and verdict', () => {
  for (const method of METHODS) {
    for (const verdict of VERDICTS) {
      for (const hash of [undefined, bytes32(7)]) {
        const att = attestation({
          method: { tag: method, values: undefined },
          result: { tag: verdict, values: undefined },
          reason: 42,
          source_sha256: hash,
          bundle_hash: hash,
        });
        const back = decode(encode(att));
        const label = `${method} ${verdict} ${hash ? 'with' : 'without'} hashes`;

        assert.equal(back.method.tag, method, label);
        assert.equal(back.result.tag, verdict, label);
        // The generated type says undefined, but the SDK decodes an unset
        // option as null.
        assert.deepEqual(back.source_sha256, hash ?? null, label);
        assert.deepEqual(back.bundle_hash, hash ?? null, label);
        assert.deepEqual(back.wasm_hash, att.wasm_hash, label);
        assert.equal(back.source_uri, att.source_uri, label);
        assert.equal(back.build_image, att.build_image, label);
        assert.equal(back.reason, 42, label);
        // Encoding what was decoded gives the same bytes.
        assert.equal(encode(back).toXDR('base64'), encode(att).toXDR('base64'), label);
      }
    }
  }
});

test('unit variants and unset options are encoded as the contract declares them', () => {
  const field = (att: Attestation, name: string) =>
    encode(att)
      .map()!
      .find((entry) => entry.key().sym().toString() === name)!
      .val();

  const method = field(attestation({ method: { tag: 'OutOfBand', values: undefined } }), 'method');
  assert.deepEqual(
    method.vec()!.map((v) => v.sym().toString()),
    ['OutOfBand'],
  );
  assert.equal(field(attestation(), 'bundle_hash').switch().name, 'scvVoid');
  const set = field(attestation({ bundle_hash: bytes32(3) }), 'bundle_hash');
  assert.deepEqual(Buffer.from(set.bytes()), bytes32(3));
});

test('get reads records from a simulation, with no key and no signature', async () => {
  const record: AttestationRecord = {
    verifier: VERIFIER,
    handle: 'alice',
    attestation: attestation({ bundle_hash: bytes32(3) }),
    ledger: 123,
  };
  const returned = overTheWire(spec.nativeToScVal([record], spec.getFunc('get').outputs()[0]!));
  let simulated = 0;
  const server = {
    simulateTransaction: async () => {
      simulated += 1;
      return {
        _parsed: true,
        id: '1',
        latestLedger: 200,
        events: [],
        minResourceFee: '0',
        transactionData: new SorobanDataBuilder(),
        result: { auth: [], retval: returned },
      };
    },
  } as unknown as rpc.Server;

  const { result } = await client(server).get({ wasm_hash: bytes32(1) });

  assert.equal(simulated, 1);
  assert.equal(result.length, 1);
  assert.equal(result[0]!.handle, 'alice');
  assert.equal(result[0]!.ledger, 123);
  assert.equal(result[0]!.attestation.method.tag, 'Sep58Rebuild');
  assert.deepEqual(result[0]!.attestation.bundle_hash, bytes32(3));
});
