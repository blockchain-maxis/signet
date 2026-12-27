import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, test } from 'node:test';
import { Client, type Attestation } from '@signet/attestation-registry-client';
import {
  Address,
  Contract,
  Keypair,
  Networks,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  xdr,
  type Operation,
  type Transaction,
} from '@stellar/stellar-sdk';
import { loadConfig, type VerifierConfig } from '../config.js';
import { toContractAttestation } from '../outcome.js';
import { StopWorkerError, TerminalJobError } from '../queue/errors.js';
import { submitAttestation } from './attest.js';

// The real generated client and signer against a JSON-RPC stub on this machine.
// Arguments are decoded with the names and types in the committed spec.json.

interface SpecFunction {
  function_v0?: { name: string; inputs: { name: string }[] };
}
const SPEC = JSON.parse(
  readFileSync(
    new URL('../../../../packages/contracts/attestation-registry/spec.json', import.meta.url),
    'utf8',
  ),
) as SpecFunction[];
const inputNames = (fn: string) =>
  SPEC.find((entry) => entry.function_v0?.name === fn)!.function_v0!.inputs.map((i) => i.name);

const KEY = Keypair.random();
const REGISTRY = StrKey.encodeContract(Buffer.alloc(32, 7));
const WASM_HASH = 'ab'.repeat(32);
const VERIFIED = toContractAttestation(WASM_HASH, {
  method: 'Sep58Rebuild',
  verdict: 'Verified',
  evidence: {
    sourceUri: 'https://example.org/source.tar.gz',
    sourceSha256: 'cd'.repeat(32),
    buildImage: `docker.io/stellar/stellar-cli@sha256:${'e'.repeat(64)}`,
  },
});

const spec = new Client({
  contractId: REGISTRY,
  networkPassphrase: Networks.TESTNET,
  rpcUrl: 'http://127.0.0.1:1',
  allowHttp: true,
}).spec;
const typeOf = (name: string) => xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name }));

/** The contract call in a transaction, its arguments by their name in spec.json. */
function callOf(envelope: string) {
  const tx = TransactionBuilder.fromXDR(envelope, Networks.TESTNET) as Transaction;
  const op = tx.operations[0] as Operation.InvokeHostFunction;
  const call = op.func.invokeContract();
  const fn = call.functionName().toString();
  const names = inputNames(fn);
  assert.equal(call.args().length, names.length);
  const args = Object.fromEntries(names.map((name, i) => [name, call.args()[i]!]));
  return { fn, args, signed: tx.signatures.length > 0 };
}

const contractError = (code: number) => xdr.ScVal.scvError(xdr.ScError.sceContract(code));

const META = new xdr.TransactionMeta(
  4,
  new xdr.TransactionMetaV4({
    ext: new xdr.ExtensionPoint(0),
    txChangesBefore: [],
    operations: [],
    txChangesAfter: [],
    sorobanMeta: null,
    events: [],
    diagnosticEvents: [],
  }),
).toXDR('base64');

const RESULT = new xdr.TransactionResult({
  feeCharged: new xdr.Int64(1),
  result: xdr.TransactionResultResult.txFailed([]),
  ext: new xdr.TransactionResultExt(0),
}).toXDR('base64');

/** What the host logs when a contract returns error `code`. */
const diagnosticEvent = (code: number) =>
  new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId: null,
      type: xdr.ContractEventType.diagnostic(),
      body: new xdr.ContractEventBody(
        0,
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol('error'), contractError(code)],
          data: xdr.ScVal.scvVoid(),
        }),
      ),
    }),
  }).toXDR('base64');

interface Chain {
  /** What `get_by` finds. */
  held?: Attestation;
  /** The contract error `attest` gives in simulation, or once on-chain. */
  simulated?: number;
  onChain?: number;
  /** How many sends answer 503 first. */
  unavailable?: number;
}

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
});

/** A Soroban RPC that holds one record, and what it was asked to do. */
async function rpcStub(chain: Chain = {}) {
  const seen = { sends: 0, landed: [] as ReturnType<typeof callOf>[], methods: [] as string[] };
  let unavailable = chain.unavailable ?? 0;
  let last = '';

  const answer = (method: string, params: { transaction?: string }): unknown => {
    switch (method) {
      case 'getLedgerEntries': {
        const id = xdr.PublicKey.publicKeyTypeEd25519(KEY.rawPublicKey());
        const entry = new xdr.AccountEntry({
          accountId: id,
          balance: new xdr.Int64(1_000_000_000),
          seqNum: new xdr.Int64(1),
          numSubEntries: 0,
          inflationDest: null,
          flags: 0,
          homeDomain: '',
          thresholds: Buffer.from([1, 0, 0, 0]),
          signers: [],
          ext: new xdr.AccountEntryExt(0),
        });
        const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: id }));
        return {
          latestLedger: 100,
          entries: [
            {
              key: key.toXDR('base64'),
              xdr: xdr.LedgerEntryData.account(entry).toXDR('base64'),
              lastModifiedLedgerSeq: 1,
            },
          ],
        };
      }
      case 'simulateTransaction': {
        const { fn } = callOf(params.transaction!);
        const data = new SorobanDataBuilder();
        let value = xdr.ScVal.scvVoid();
        if (fn === 'attest') {
          data.setReadWrite([new Contract(REGISTRY).getFootprint()]);
          if (chain.simulated) {
            return {
              latestLedger: 100,
              error: `HostError: Error(Contract, #${chain.simulated})`,
              events: [],
            };
          }
        } else {
          assert.equal(fn, 'get_by');
          if (chain.held) {
            value = spec.nativeToScVal(
              {
                attestation: chain.held,
                handle: 'alice',
                ledger: 90,
                verifier: KEY.publicKey(),
              },
              typeOf('AttestationRecord'),
            );
          }
        }
        return {
          latestLedger: 100,
          minResourceFee: '100',
          transactionData: data.build().toXDR('base64'),
          results: [{ auth: [], xdr: value.toXDR('base64') }],
          events: [],
        };
      }
      case 'sendTransaction':
        last = params.transaction!;
        seen.landed.push(callOf(last));
        return { status: 'PENDING', hash: 'f'.repeat(64), latestLedger: 100 };
      case 'getTransaction':
        return {
          status: chain.onChain ? 'FAILED' : 'SUCCESS',
          latestLedger: 101,
          ledger: 101,
          createdAt: '0',
          applicationOrder: 1,
          feeBump: false,
          envelopeXdr: last,
          resultXdr: RESULT,
          resultMetaXdr: META,
          diagnosticEventsXdr: chain.onChain ? [diagnosticEvent(chain.onChain)] : [],
        };
      default:
        return assert.fail(`unexpected RPC method ${method}`);
    }
  };

  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const { id, method, params } = JSON.parse(body) as {
        id: unknown;
        method: string;
        params: { transaction?: string };
      };
      seen.methods.push(method);
      if (method === 'sendTransaction' && (seen.sends++, unavailable-- > 0)) {
        res.writeHead(503).end('unavailable');
        return;
      }
      try {
        const result = answer(method, params);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
      } catch (error) {
        res.writeHead(400).end(String(error));
      }
    });
  });
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return { seen, url: `http://127.0.0.1:${port}` };
}

const configFor = (url: string, env: Record<string, string> = {}): VerifierConfig => ({
  ...loadConfig({
    VERIFIER_SECRET_KEY: KEY.secret(),
    VERIFIER_HANDLE: 'alice',
    ATTESTATION_REGISTRY_ID: REGISTRY,
    ...env,
  }),
  registryRpcUrl: url,
});
const retry = { baseDelayMs: 1 };

/** Runs `fn` and returns what it logged. The test runner's own output passes through. */
async function logged(fn: () => Promise<unknown>): Promise<string> {
  let out = '';
  const streams = [process.stdout, process.stderr];
  const writes = streams.map((stream) => stream.write);
  streams.forEach((stream, i) => {
    stream.write = ((chunk: string | Uint8Array, ...rest: never[]) => {
      if (typeof chunk !== 'string') return writes[i]!.call(stream, chunk, ...rest);
      out += chunk;
      return true;
    }) as typeof stream.write;
  });
  try {
    await fn();
  } finally {
    streams.forEach((stream, i) => (stream.write = writes[i]!));
  }
  return out;
}

test('signs and submits, and the arguments decode back to the attestation', async () => {
  for (const att of [
    VERIFIED,
    toContractAttestation(WASM_HASH, {
      method: 'Sep55Attestation',
      verdict: 'Unreproducible',
      slug: 'sep55_attestation_not_found',
      evidence: {},
    }),
  ]) {
    const { seen, url } = await rpcStub();
    const outcome = await submitAttestation(att, configFor(url), { retry });
    server!.close();
    assert.deepEqual(outcome, { status: 'submitted', txHash: 'f'.repeat(64), ledger: 101 });
    assert.equal(seen.landed.length, 1);
    const { fn, args, signed } = seen.landed[0]!;
    assert.equal(fn, 'attest');
    assert.equal(signed, true);
    assert.equal(Address.fromScVal(args.verifier!).toString(), KEY.publicKey());
    const decoded = spec.scValToNative<Attestation>(args.att!, typeOf('Attestation'));
    assert.deepEqual(plain(decoded), plain(att));
  }
});

/** Hashes as hex, and an unset option as null, however it was spelled. */
const plain = (att: Attestation) => ({
  ...att,
  method: att.method.tag,
  result: att.result.tag,
  wasm_hash: Buffer.from(att.wasm_hash).toString('hex'),
  source_sha256: att.source_sha256 ? Buffer.from(att.source_sha256).toString('hex') : null,
  bundle_hash: att.bundle_hash ? Buffer.from(att.bundle_hash).toString('hex') : null,
});

test('a verdict the registry already holds is not sent again', async () => {
  const { seen, url } = await rpcStub({ held: VERIFIED });
  const log = await logged(async () => {
    const outcome = await submitAttestation(VERIFIED, configFor(url), { retry });
    assert.deepEqual(outcome, { status: 'unchanged' });
  });
  assert.equal(seen.sends, 0);
  assert.match(log, /attest\.unchanged/);
});

test('any changed field is sent again', async () => {
  for (const change of [
    { source_uri: 'https://example.org/other.tar.gz' },
    { source_sha256: Buffer.alloc(32, 1) },
    { source_sha256: undefined },
    { build_image: '' },
    { reason: 11, result: { tag: 'Mismatch', values: undefined } },
  ] as Partial<Attestation>[]) {
    const { seen, url } = await rpcStub({ held: { ...VERIFIED, ...change } });
    await submitAttestation(VERIFIED, configFor(url), { retry });
    server!.close();
    assert.equal(seen.landed.length, 1, Object.keys(change)[0]);
  }
});

test('a verifier that may not sign stops the worker', async () => {
  // HandleNotBound, found by the simulation and then only on-chain.
  for (const chain of [{ simulated: 4 }, { onChain: 4 }, { simulated: 3 }, { simulated: 13 }]) {
    const { url } = await rpcStub(chain);
    const log = await logged(() =>
      assert.rejects(submitAttestation(VERIFIED, configFor(url), { retry }), StopWorkerError),
    );
    server!.close();
    assert.match(log, /verifier\.not_eligible/);
  }
});

test('a full hash and an attestation the contract never accepts end the job', async () => {
  for (const [code, message] of [
    [10, /attest\.hash_full/],
    [6, /attest\.invalid/],
    [8, /attest\.invalid/],
    [9, /attest\.invalid/],
  ] as const) {
    const { url } = await rpcStub({ simulated: code });
    const log = await logged(() =>
      assert.rejects(submitAttestation(VERIFIED, configFor(url), { retry }), TerminalJobError),
    );
    server!.close();
    assert.match(log, message);
  }
});

test('a 503 on send is retried', async () => {
  const { seen, url } = await rpcStub({ unavailable: 1 });
  const outcome = await submitAttestation(VERIFIED, configFor(url), { retry });
  assert.equal(outcome.status, 'submitted');
  assert.equal(seen.sends, 2);
  assert.equal(seen.landed.length, 1);
});

test('a dry run calls no RPC and logs the attestation', async () => {
  const { seen, url } = await rpcStub();
  for (const env of [
    { VERIFIER_DRY_RUN: 'true' },
    { VERIFIER_SECRET_KEY: '' },
    { ATTESTATION_REGISTRY_ID: '' },
  ] as Record<string, string>[]) {
    const log = await logged(async () => {
      const outcome = await submitAttestation(VERIFIED, configFor(url, env), { retry });
      assert.deepEqual(outcome, { status: 'dry_run' });
    });
    const line = JSON.parse(log) as { submitted: boolean; attestation: { wasmHash: string } };
    assert.equal(line.submitted, false);
    assert.equal(line.attestation.wasmHash, WASM_HASH);
  }
  assert.deepEqual(seen.methods, []);
});

test('no log line holds the secret or the signed envelope', async () => {
  for (const chain of [
    {},
    { held: VERIFIED },
    { onChain: 4 },
    { simulated: 9 },
    { unavailable: 9 },
  ]) {
    const { url } = await rpcStub(chain);
    const log = await logged(() =>
      submitAttestation(VERIFIED, configFor(url), { retry }).catch(() => undefined),
    );
    server!.close();
    assert.ok(log.length > 0);
    assert.ok(!log.includes(KEY.secret()));
    // Every base64 transaction envelope starts with its type, which is this.
    assert.ok(!log.includes('AAAAAgAAAA'));
  }
});
