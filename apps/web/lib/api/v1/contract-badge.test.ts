import assert from 'node:assert/strict';
import test from 'node:test';
import { ContractNotFound, RpcUnavailable } from '@signet/spec';
import type { AttestationSource, SourceRecord } from '../../verification/source.ts';
import { getVerification } from '../../verification/verify.ts';
import { BADGE_CACHE_CONTROL } from './badge.ts';
import { contractBadgeHandler, type ContractBadgeDeps } from './contract-badge.ts';

const CONTRACT = 'CAMYYJCHOQZSTF2KF6WY4UMFXS75VI46NEGKWE6XHWFULYD46BE5EUXZ';
const HASH = 'a'.repeat(64);
const ACCENT = '#e05a4b';
const GREY = '#5c5952';

const record = (over: Partial<SourceRecord> = {}, verifier = 'G1'): SourceRecord => ({
  verifier: { name: verifier, url: null, handle: null, address: verifier },
  signed: true,
  method: 'Sep58Rebuild',
  result: 'Verified',
  reasonCode: 0,
  sourceUri: 'github:acme/token',
  sourceSha256: null,
  buildImage: null,
  bundleHash: null,
  rebuiltHash: null,
  processedAt: '2026-12-22T12:00:00.000Z',
  ledger: 1,
  tx: null,
  ...over,
});

const source = (
  kind: AttestationSource['kind'],
  forWasm: AttestationSource['forWasm'],
): AttestationSource => ({
  id: kind,
  kind,
  name: kind,
  registry: kind === 'onchain' ? { contractId: 'CREG', network: 'testnet' } : null,
  forWasm,
});

/** The real aggregator over fake sources, so the badge is tested on what #1161 returns. */
function deps(signed: SourceRecord[], reported: SourceRecord[] = []): ContractBadgeDeps {
  const sources = [
    source('onchain', async (hash) => (hash === HASH ? signed : [])),
    source('reported', async () => reported),
  ];
  return {
    network: 'testnet',
    liveWasmHash: async () => ({ type: 'wasm', wasmHash: HASH }),
    loadVerification: (hash) => getVerification(hash, { sources }),
    rateLimit: async () => ({ ok: true }),
  };
}

async function get(
  d: ContractBadgeDeps,
  { file = `${CONTRACT}.svg`, query = '', headers = {}, method = 'GET' } = {},
) {
  const url = `http://localhost/api/v1/badge/contract/${encodeURIComponent(file)}${query}`;
  const res = await contractBadgeHandler(d)(new Request(url, { headers, method }), {
    params: Promise.resolve({ file }),
  });
  const body = await res.text();
  const [, message, network] = [...body.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]);
  return { res, body, message, network, state: res.headers.get('X-Signet-Badge-State') };
}

const down: ContractBadgeDeps = {
  ...deps([]),
  loadVerification: (hash) =>
    getVerification(hash, {
      sources: [
        source('onchain', async () => {
          throw new Error('rpc down');
        }),
      ],
    }),
};

const STATES: Array<[state: string, message: string, d: ContractBadgeDeps, accent: boolean]> = [
  ['source-rebuilt', 'rebuilt from source · 2 signers', deps([record(), record({}, 'G2')]), true],
  ['build-attested', 'GitHub build attested', deps([record({ method: 'Sep55Attestation' })]), true],
  [
    'source-submitted',
    'source submitted · 1 signer',
    deps([record({ method: 'OutOfBand' })]),
    false,
  ],
  ['mismatch', 'code does not match source', deps([record({ result: 'Mismatch' })]), false],
  ['unverified', 'not verified', deps([]), false],
  ['unavailable', 'status unavailable', down, false],
];

for (const [state, message, d, accent] of STATES) {
  test(`the ${state} badge says "${message}"`, async () => {
    const flat = await get(d);
    const plain = await get(d, { query: '?style=plain' });
    for (const badge of [flat, plain]) {
      assert.equal(badge.res.status, 200);
      assert.equal(badge.res.headers.get('Content-Type'), 'image/svg+xml; charset=utf-8');
      assert.equal(badge.state, state);
      assert.equal(badge.message, message);
      assert.equal(badge.network, 'TESTNET');
      assert.match(badge.body, /<pattern /, 'a test network is striped');
      assert.doesNotMatch(badge.body, /(?<!not )\bverified\b|approved/i);
      assert.equal(
        badge.res.headers.get('Cache-Control'),
        state === 'unavailable' ? 'no-store' : BADGE_CACHE_CONTROL,
      );
    }
    assert.equal(flat.body.includes(ACCENT), accent);
    assert.equal(flat.body.includes(GREY), state === 'unavailable');
    assert.equal(plain.body.includes(ACCENT), false);
  });
}

test('a signed Mismatch wins over a signed Verified, whichever method or order', async () => {
  const verified = record();
  const mismatch = record({ method: 'OutOfBand', result: 'Mismatch' }, 'G2');
  for (const records of [
    [verified, mismatch],
    [mismatch, verified],
  ]) {
    assert.equal((await get(deps(records))).state, 'mismatch');
  }
});

test('the strongest method wins, and counts only its own signers', async () => {
  const rebuild = record();
  const github = record({ method: 'Sep55Attestation' }, 'G2');
  const submitted = record({ method: 'OutOfBand' }, 'G3');
  const all = await get(deps([submitted, github, rebuild]));
  assert.equal(all.message, 'rebuilt from source · 1 signer');
  assert.equal((await get(deps([submitted, github]))).state, 'build-attested');
});

test('one verifier with two records of a method is one signer', async () => {
  assert.equal(
    (await get(deps([record(), record({ ledger: 2 })]))).message,
    'rebuilt from source · 1 signer',
  );
});

test('reported, unsigned results never change the badge', async () => {
  const reported = [record({ signed: false }), record({ signed: false, result: 'Mismatch' }, 'G2')];
  assert.equal((await get(deps([], reported))).state, 'unverified');
  assert.equal((await get(deps([record()], reported))).message, 'rebuilt from source · 1 signer');
});

test('a signed check with no match, or only an upgrade check, is unverified', async () => {
  for (const over of [
    { result: 'Unreproducible' },
    { result: 'Error' },
    { method: 'UpgradeCheck', result: 'Passed' },
  ] as const) {
    assert.equal((await get(deps([record(over)]))).state, 'unverified');
  }
});

test('a missing contract and an asset contract are unverified', async () => {
  const missing = await get({
    ...deps([record()]),
    liveWasmHash: async () => {
      throw new ContractNotFound(CONTRACT, 'testnet');
    },
  });
  assert.equal(missing.state, 'unverified');
  const asset = await get({
    ...deps([record()]),
    liveWasmHash: async () => ({ type: 'stellar_asset' }),
  });
  assert.equal(asset.state, 'unverified');
});

test('what could not be read is unavailable, never a verdict', async () => {
  const rpcDown = await get({
    ...deps([record()]),
    liveWasmHash: async () => {
      throw new RpcUnavailable('http://rpc.test', new Error('down'));
    },
  });
  assert.equal(rpcDown.state, 'unavailable');
  const noRegistry = await get({
    ...deps([]),
    loadVerification: (hash) => getVerification(hash, { sources: [] }),
  });
  assert.equal(noRegistry.state, 'unavailable');
  assert.equal(noRegistry.res.headers.get('Cache-Control'), 'no-store');
});

test('a malformed address is unverified, never looked up and never echoed', async () => {
  const d: ContractBadgeDeps = {
    ...deps([record()]),
    liveWasmHash: async () => assert.fail('looked up'),
  };
  for (const file of [
    'nonsense.svg',
    '<script>alert(1)</script>.svg',
    `${CONTRACT.slice(0, -1)}A.svg`,
    CONTRACT,
  ]) {
    const { res, body, state, message } = await get(d, { file });
    assert.equal(res.status, 200);
    assert.equal(state, 'unverified', file);
    assert.equal(message, 'not verified');
    assert.doesNotMatch(body, /nonsense|script|alert|CAMY/);
  }
});

test('?network= accepts this network and never answers for another', async () => {
  const d = deps([record()]);
  assert.equal((await get(d, { query: '?network=testnet' })).state, 'source-rebuilt');
  const other = await get(d, { query: '?network=public' });
  assert.equal(other.state, 'unavailable');
  assert.equal(other.network, 'MAINNET');
  const unknown = await get(d, { query: '?network=%3Cb%3Enope' });
  assert.equal(unknown.state, 'unavailable');
  assert.equal(unknown.network, 'TESTNET');
  assert.doesNotMatch(unknown.body, /nope/);
});

test('a matching If-None-Match is a 304, and HEAD has no body', async () => {
  const d = deps([record()]);
  const etag = (await get(d)).res.headers.get('ETag')!;
  const again = await get(d, { headers: { 'If-None-Match': etag } });
  assert.equal(again.res.status, 304);
  assert.equal(again.body, '');
  assert.equal(again.state, 'source-rebuilt');
  const head = await get(d, { method: 'HEAD' });
  assert.equal(head.res.status, 200);
  assert.equal(head.body, '');
});

test('over the rate limit is a grey, uncached image, and nothing is read', async () => {
  const { res, state } = await get({
    ...deps([record()]),
    liveWasmHash: async () => assert.fail('looked up'),
    rateLimit: async (key) => {
      assert.match(key, /^v1:badge:/);
      return { ok: false };
    },
  });
  assert.equal(res.status, 200);
  assert.equal(state, 'unavailable');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
});
