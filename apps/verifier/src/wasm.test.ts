import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hash as hashBytes, xdr, type rpc } from '@stellar/stellar-sdk';
import type { SpecRpcServer } from '@signet/spec/fetch';
import { resolveWasm } from './wasm.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(__dirname, '..', '..', '..', 'packages', 'fixtures', 'data');

const REGISTRY = 'CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN';
const SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const REGISTRY_WASM_HASH = '936996c74b7d383c56ec174857b15927cdd29478c6909da332b4dec8b67335fe';

const CFG = {
  sourceNetwork: 'testnet' as const,
  sourceRpcUrl: 'https://soroban-testnet.stellar.org',
};

interface RecordedEntry {
  key: string;
  xdr: string;
  lastModifiedLedgerSeq?: number;
  liveUntilLedgerSeq?: number;
}

function loadRecordedResponse(filename: string): rpc.Api.GetLedgerEntriesResponse {
  const raw = JSON.parse(readFileSync(join(FIXTURES_DIR, filename), 'utf8')) as {
    payload: { latestLedger: number; entries?: RecordedEntry[] };
  };
  return {
    latestLedger: raw.payload.latestLedger,
    entries: (raw.payload.entries ?? []).map((e) => ({
      key: xdr.LedgerKey.fromXDR(e.key, 'base64'),
      val: xdr.LedgerEntryData.fromXDR(e.xdr, 'base64'),
      lastModifiedLedgerSeq: e.lastModifiedLedgerSeq,
      liveUntilLedgerSeq: e.liveUntilLedgerSeq,
    })),
  };
}

class StubServer implements SpecRpcServer {
  calls = 0;
  readonly keyTypes: string[] = [];
  private readonly handler: (keys: xdr.LedgerKey[]) => Promise<rpc.Api.GetLedgerEntriesResponse>;

  constructor(handler: (keys: xdr.LedgerKey[]) => Promise<rpc.Api.GetLedgerEntriesResponse>) {
    this.handler = handler;
  }

  async getLedgerEntries(...keys: xdr.LedgerKey[]): Promise<rpc.Api.GetLedgerEntriesResponse> {
    this.calls += 1;
    for (const k of keys) this.keyTypes.push(k.switch().name);
    return this.handler(keys);
  }

  async getContractWasmByContractId(): Promise<Buffer> {
    throw new Error('unexpected getContractWasmByContractId call');
  }
}

test('contract ID resolves to its wasmHash and verified bytes via injected server', async () => {
  const instanceResp = loadRecordedResponse('registry-instance-entry.json');
  const codeResp = loadRecordedResponse('contract-wasm-entry.json');
  const expectedBytes = codeResp.entries[0]!.val.contractCode().code();

  const server = new StubServer(async (keys) => {
    const k = keys[0]!;
    if (k.switch().name === 'contractData') return instanceResp;
    if (k.switch().name === 'contractCode') return codeResp;
    return { entries: [], latestLedger: 4887004 };
  });

  const res = await resolveWasm(REGISTRY, CFG, { server });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.wasmHash, REGISTRY_WASM_HASH);
    assert.equal(res.contractId, REGISTRY);
    assert.equal(res.network, 'testnet');
    assert.deepEqual(Buffer.from(res.bytes), expectedBytes);
  }
  assert.deepEqual(server.keyTypes, ['contractData', 'contractCode']);
});

test('SAC instance returns stellar_asset outcome without fetching contract code', async () => {
  const sacResp = loadRecordedResponse('sac-instance-entry.json');
  const server = new StubServer(async () => sacResp);

  const res = await resolveWasm(SAC, CFG, { server });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.kind, 'stellar_asset');
    assert.equal(res.transient, false);
    if (res.kind === 'stellar_asset') {
      assert.equal(res.contractId, SAC);
      assert.equal(res.network, 'testnet');
    }
  }
  assert.equal(server.calls, 1);
  assert.deepEqual(server.keyTypes, ['contractData']);
});

test('RPC failure is marked transient', async () => {
  const server = new StubServer(async () => {
    throw new Error('ECONNREFUSED');
  });

  const res = await resolveWasm(REGISTRY_WASM_HASH, CFG, { server });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.kind, 'rpc_unavailable');
    assert.equal(res.transient, true);
  }
});

test('missing code entry returns not_found (non-transient) and non-wasm bytes return invalid_wasm', async () => {
  const emptyServer = new StubServer(async () => ({ entries: [], latestLedger: 1 }));
  const notFound = await resolveWasm(REGISTRY_WASM_HASH, CFG, { server: emptyServer });
  assert.equal(notFound.ok, false);
  if (!notFound.ok) {
    assert.equal(notFound.kind, 'not_found');
    assert.equal(notFound.transient, false);
  }

  const bogus = Buffer.from('not-a-wasm-module');
  const bogusHash = hashBytes(bogus).toString('hex');
  const badWasmServer = new StubServer(async (keys) => ({
    latestLedger: 1,
    entries: [
      {
        key: keys[0]!,
        val: xdr.LedgerEntryData.contractCode(
          new xdr.ContractCodeEntry({
            ext: xdr.ContractCodeEntryExt.fromXDR(Buffer.alloc(4)),
            hash: Buffer.from(bogusHash, 'hex'),
            code: bogus,
          }),
        ),
      },
    ],
  }));
  const invalid = await resolveWasm(bogusHash, CFG, { server: badWasmServer });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) {
    assert.equal(invalid.kind, 'invalid_wasm');
    assert.equal(invalid.transient, false);
  }
});
