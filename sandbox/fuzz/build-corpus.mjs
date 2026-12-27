#!/usr/bin/env node
// Builds the fuzz seed corpus (#525, #1216) from the protocol transcripts (#522)
// in sandbox/protocol/transcripts plus protocol-30-only XDR seeds: real exchanges,
// so the fuzzer starts from messages the simulator accepts.
//
//   node sandbox/fuzz/build-corpus.mjs
//
// corpus/framing     each transcript, whole (requests and replies)
// corpus/dispatch    each transcript's requests, as one session
// corpus/xdr_params  every base64 XDR value in them, decoded, behind a lane byte
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const transcripts = join(here, '../protocol/transcripts');
const corpus = join(here, 'corpus');

const put = (target, bytes, name = createHash('sha1').update(bytes).digest('hex')) => {
  const dir = join(corpus, target);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), bytes);
};

// Protocol 30-only XDR seeds (#1216):
// 1. ScVal::Address(ScAddress::MuxedContract({ contractId: 0x2a*32, id: 42 })) (CAP-84)
const P30_MUXED_CONTRACT_SCVAL_B64 =
  'AAAAEgAAAAUAAAAAAAAAKioqKioqKioqKioqKioqKioqKioqKioqKioqKioqKioq';
// 2. Real testnet protocol 30 TransactionMetaV4 from ledger 6420436
//    tx 9f3a04f9f9e43f2777d8b8ad465f65eae2a84ae35c92b7b0eb5f512f060856df
const P30_TESTNET_TX_HASH = '9f3a04f9f9e43f2777d8b8ad465f65eae2a84ae35c92b7b0eb5f512f060856df';
const P30_TESTNET_TX_META_B64 =
  'AAAABAAAAAAAAAACAAAAAwBh99QAAAAAAAAAAHlvpTxVhACsHTXWYY5F0277xWTf1WHcHgyDPFJv9C0zAAAAADwtlMgAW6LSAAABCQAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAAAAAAAAAAAAAAAAAAMAAAAAAGH2VwAAAABrLTGeAAAAAAAAAAEAYffUAAAAAAAAAAB5b6U8VYQArB011mGORdNu+8Vk39Vh3B4MgzxSb/QtMwAAAAA8LZTIAFui0gAAAQoAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAAAAAAAAAAAAAAAAAADAAAAAABh99QAAAAAay05DwAAAAAAAAABAAAAAAAAAAMAAAADAGH30wAAAAAAAAAAEH3Rayw4M0iCLoEe96rPFNGYim8AVHJU0z4ebYZW4JwCMmSJKhqCzwAAAKIAAANZAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAwAAAAAAW6LuAAAAAGsNkIMAAAAAAAAAAQBh99QAAAAAAAAAABB90WssODNIgi6BHveqzxTRmIpvAFRyVNM+Hm2GVuCcAjJkceGjms8AAACiAAADWQAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAAAAAAAAAAAAAAAAAAMAAAAAAFui7gAAAABrDZCDAAAAAAAAAAAAYffUAAAAAAAAAAAg3d2D6+BbZsWpgWRsvaZ2V25D3jVa2iQ9bLlQ7RdA9wAAABdIdugAAGH31AAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAdeSi3LCcDzP6vfrn/TvTVBKVai5efybRQ6iyEK00c5hAAAAAQAAAAAAAAAEAAAADwAAAAh0cmFuc2ZlcgAAABIAAAAAAAAAABB90WssODNIgi6BHveqzxTRmIpvAFRyVNM+Hm2GVuCcAAAAEgAAAAAAAAAAIN3dg+vgW2bFqYFkbL2mdlduQ941WtokPWy5UO0XQPcAAAAOAAAABm5hdGl2ZQAAAAAACgAAAAAAAAAAAAAAF0h26AAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAHXkotywnA8z+r365/0701QSlWouXn8m0UOoshCtNHOYQAAAAEAAAAAAAAAAgAAAA8AAAADZmVlAAAAABIAAAAAAAAAAHlvpTxVhACsHTXWYY5F0277xWTf1WHcHgyDPFJv9C0zAAAACgAAAAAAAAAAAAAAAAAAAGQAAAAA';

for (const target of ['framing', 'dispatch', 'xdr_params']) rmSync(join(corpus, target), { recursive: true, force: true });

const xdrValues = new Set();
const collect = (value, key = '') => {
  if (Array.isArray(value)) value.forEach((v) => collect(v, key));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) collect(v, k);
  else if (typeof value === 'string' && /(^|_)xdr$/.test(key) && value.length > 0) xdrValues.add(value);
};

for (const file of readdirSync(transcripts).filter((f) => f.endsWith('.ndjson')).sort()) {
  const normalized = readFileSync(join(transcripts, file), 'utf8').replace(/\r\n/g, '\n');
  const text = Buffer.from(normalized, 'utf8');
  put('framing', text);
  const lines = normalized.split('\n').filter(Boolean);
  // Requests are the lines the client wrote: they open with the version.
  const requests = lines.filter((l) => l.startsWith('{"version":1'));
  put('dispatch', Buffer.from(requests.join('\n') + '\n'));
  for (const line of lines) collect(JSON.parse(line));
}
for (const value of [...xdrValues].sort()) {
  const bytes = Buffer.from(value, 'base64');
  for (const lane of [0, 1, 2]) put('xdr_params', Buffer.concat([Buffer.from([lane]), bytes]));
}

// Named p30-only seeds (lane byte 2 steers to p30 in a three-lane build and wraps in single-lane builds).
put(
  'xdr_params',
  Buffer.concat([Buffer.from([2]), Buffer.from(P30_MUXED_CONTRACT_SCVAL_B64, 'base64')]),
  'p30_muxed_contract_scval',
);
put(
  'xdr_params',
  Buffer.concat([Buffer.from([2]), Buffer.from(P30_TESTNET_TX_META_B64, 'base64')]),
  `p30_txmeta_${P30_TESTNET_TX_HASH}`,
);

for (const target of ['framing', 'dispatch', 'xdr_params']) {
  console.log(`${target}: ${readdirSync(join(corpus, target)).length} seeds`);
}
