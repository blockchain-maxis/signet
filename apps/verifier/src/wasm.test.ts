import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveWasm } from './wasm.ts';

const CID = 'C' + 'A'.repeat(55);
const HASH = 'd'.repeat(64);
const CFG = { network: 'testnet', rpcUrl: 'https://soroban-testnet.stellar.org' };

test('contract ID resolves to wasmHash and bytes', async () => {
  const bytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d]);
  const res = await resolveWasm(CID, CFG, {
    fetchWasmHash: async () => ({ executableType: 'wasm', wasmHash: HASH }),
    fetchWasmByHash: async () => bytes,
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.wasmHash, HASH);
    assert.equal(res.contractId, CID);
    assert.deepEqual(res.bytes, bytes);
  }
});

test('stellar_asset returns terminal outcome without fetching code', async () => {
  let codeFetched = false;
  const res = await resolveWasm(CID, CFG, {
    fetchWasmHash: async () => ({ executableType: 'stellar_asset' }),
    fetchWasmByHash: async () => {
      codeFetched = true;
      return new Uint8Array();
    },
  });
  assert.equal(codeFetched, false);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.kind, 'stellar_asset');
    assert.equal(res.transient, false);
  }
});

test('RPC failure is marked transient', async () => {
  const err = new Error('timeout');
  err.name = 'RpcUnavailable';
  const res = await resolveWasm(HASH, CFG, {
    fetchWasmHash: async () => ({ executableType: 'wasm', wasmHash: HASH }),
    fetchWasmByHash: async () => {
      throw err;
    },
  });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.kind, 'rpc_unavailable');
    assert.equal(res.transient, true);
  }
});
