#!/usr/bin/env node
// Writes calls-getLedgerEntries.json: what an RPC would answer for a pair of
// contracts where one calls the other (#552), built from the sandbox's
// `caller` and `callee` fixture WASMs (sandbox/fixtures), and a deployed
// `counter_v1` for signet dev --ci's tests (#639). Not a recording:
// the contracts are not deployed anywhere. Their ids are sha256 of a fixed
// label, and their entries are dated before the registry's fork ledger
// (4887004) with the registry's TTL, so a fork of them sees no drift.
//
// Also writes calls-transactions.json: three successful invocations of
// counter_v1 (get, increment, get), as getTransactions would page them, for
// signet sandbox upgrade-check's tests (#1195). Their metas carry what
// counter_v1 returns on the fork (0, 1, 0) and no events, so each replays
// at high fidelity. Their footprints name the contract's instance and code,
// and callee's instance, which a session of counter_v1 has not read before
// it prefetches them (#1206).
//
//   node cli/internal/rpc/testdata/registry/generate-calls.mjs
//
// Needs the workspace installed (the Stellar SDK is resolved from packages/spec).

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const { xdr, StrKey, Keypair, Account, TransactionBuilder, Operation, SorobanDataBuilder } =
  createRequire(join(root, 'packages', 'spec', 'package.json'))('@stellar/stellar-sdk');

const LAST_MODIFIED = 4880000;
const LIVE_UNTIL = 4916420;
const sha = (b) => createHash('sha256').update(b).digest();

const entries = [];
const ids = {};
const keys = {};
for (const name of ['caller', 'callee', 'counter_v1']) {
  const wasm = readFileSync(join(root, 'sandbox', 'fixtures', 'wasm', `${name}.wasm`));
  const hash = sha(wasm);
  const id = sha(`signet-test-${name}`);
  ids[name] = StrKey.encodeContract(id);
  const address = xdr.ScAddress.scAddressTypeContract(id);
  const instanceKey = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: address,
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
  const instance = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: new xdr.ExtensionPoint(0),
      contract: address,
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableWasm(hash),
          storage: null,
        }),
      ),
    }),
  );
  const codeKey = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash }));
  keys[name] = { instance: instanceKey, code: codeKey };
  const code = xdr.LedgerEntryData.contractCode(
    new xdr.ContractCodeEntry({ ext: new xdr.ContractCodeEntryExt(0), hash, code: wasm }),
  );
  for (const [key, data] of [
    [instanceKey, instance],
    [codeKey, code],
  ]) {
    entries.push({
      key: key.toXDR('base64'),
      xdr: data.toXDR('base64'),
      lastModifiedLedgerSeq: LAST_MODIFIED,
      liveUntilLedgerSeq: LIVE_UNTIL,
      extXdr: 'AAAAAA==',
    });
  }
}

writeFileSync(
  join(here, 'calls-getLedgerEntries.json'),
  `${JSON.stringify({ contracts: ids, entries }, null, 2)}\n`,
);
const PASSPHRASE = 'Test SDF Network ; September 2015';
const user = Keypair.fromRawEd25519Seed(sha('signet-test-user'));
const calls = [
  ['get', 4886990, xdr.ScVal.scvU32(0)],
  ['increment', 4886995, xdr.ScVal.scvU32(1)],
  ['get', 4887000, xdr.ScVal.scvU32(0)],
];
const { instance, code } = keys.counter_v1;
const other = keys.callee.instance;
const footprint = (fn) =>
  fn === 'get' ? [[instance, code, other], []] : [[code, other], [instance]];
const transactions = calls.map(([fn, ledger, returnValue], i) => {
  const tx = new TransactionBuilder(new Account(user.publicKey(), String(100 + i)), {
    fee: '100000',
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(
      Operation.invokeContractFunction({ contract: ids.counter_v1, function: fn, args: [] }),
    )
    .setSorobanData(new SorobanDataBuilder().setFootprint(...footprint(fn)).build())
    .setTimeout(0)
    .build();
  tx.sign(user);
  const meta = new xdr.TransactionMeta(
    4,
    new xdr.TransactionMetaV4({
      ext: new xdr.ExtensionPoint(0),
      txChangesBefore: [],
      operations: [
        new xdr.OperationMetaV2({ ext: new xdr.ExtensionPoint(0), changes: [], events: [] }),
      ],
      txChangesAfter: [],
      sorobanMeta: new xdr.SorobanTransactionMetaV2({
        ext: new xdr.SorobanTransactionMetaExt(0),
        returnValue,
      }),
      events: [],
      diagnosticEvents: [],
    }),
  );
  return {
    status: 'SUCCESS',
    txHash: tx.hash().toString('hex'),
    applicationOrder: 1,
    feeBump: false,
    envelopeXdr: tx.toEnvelope().toXDR('base64'),
    resultMetaXdr: meta.toXDR('base64'),
    ledger,
    createdAt: 1790458607 - (4887004 - ledger) * 5,
  };
});
writeFileSync(
  join(here, 'calls-transactions.json'),
  `${JSON.stringify({ contract: ids.counter_v1, transactions }, null, 2)}\n`,
);
console.log(
  Object.entries(ids)
    .map(([name, id]) => `${name} ${id}`)
    .join('\n'),
);
