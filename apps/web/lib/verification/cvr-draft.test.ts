import assert from 'node:assert/strict';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { cvrDraftHandler, type CvrDraftDeps, type DraftDocument } from './cvr-draft.ts';
import type { AttestationSource, SourceRecord } from './source.ts';
import { errorSchema, statusSchema } from './testdata/cvr-draft.schema.ts';
import { getVerification } from './verify.ts';

const HASH = 'a'.repeat(64);
const COMMIT = 'c'.repeat(40);
const BASE = 'https://signet.example';

const ajv = new Ajv2020({ allErrors: true, strict: false });
ajv.addFormat('date-time', (s: string) => /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(s));
ajv.addFormat('uri', (s: string) => URL.canParse(s));
const validStatus = ajv.compile(statusSchema);
const validError = ajv.compile(errorSchema);

const record = (over: Partial<SourceRecord> = {}): SourceRecord => ({
  verifier: { name: 'Ada', url: null, handle: 'ada', address: 'GADA' },
  signed: true,
  method: 'Sep58Rebuild',
  result: 'Verified',
  reasonCode: 0,
  sourceUri: `https://codeload.github.com/org/repo/tar.gz/${COMMIT}`,
  sourceSha256: null,
  buildImage: `docker.io/stellar/stellar-cli@sha256:${'d'.repeat(64)}`,
  bundleHash: null,
  rebuiltHash: null,
  processedAt: '2026-12-22T12:00:00.000Z',
  ledger: 100,
  tx: 'f'.repeat(64),
  ...over,
});

function deps(records: SourceRecord[], kind: AttestationSource['kind'] = 'onchain'): CvrDraftDeps {
  const source: AttestationSource = {
    id: kind,
    kind,
    name: kind,
    registry: kind === 'onchain' ? { contractId: 'CREG', network: 'testnet' } : null,
    forWasm: async () => records,
  };
  return {
    verify: (hash) => getVerification(hash, { sources: [source] }),
    limit: async () => null,
    base: BASE,
  };
}

const call = (d: CvrDraftDeps, file = `${HASH}.json`, method = 'GET') =>
  cvrDraftHandler(d)(new Request(`${BASE}/api/contract-verification/wasms/${file}`, { method }), {
    params: Promise.resolve({ file }),
  });

async function document(records: SourceRecord[]): Promise<DraftDocument> {
  const res = await call(deps(records));
  assert.equal(res.status, 200);
  const body: unknown = await res.json();
  assert.ok(validStatus(body), JSON.stringify(validStatus.errors));
  return body as DraftDocument;
}

async function assertEmpty(res: Response, status: number) {
  assert.equal(res.status, status);
  assert.equal(await res.text(), '');
}

test('one verified record', async () => {
  assert.deepEqual(await document([record()]), {
    schema_version: '1.0',
    wasm_hash: HASH,
    updated_at: '2026-12-22T12:00:00.000Z',
    source_code_verifications: [
      {
        verifier: { name: '@ada', url: `${BASE}/p/ada` },
        status: 'verified',
        bldimg: `docker.io/stellar/stellar-cli@sha256:${'d'.repeat(64)}`,
        source_repo: 'https://github.com/org/repo',
        source_rev: COMMIT,
        processed_at: '2026-12-22T12:00:00.000Z',
        results_urls: [
          `https://stellar.expert/explorer/testnet/tx/${'f'.repeat(64)}`,
          `${BASE}/verify/${HASH}`,
        ],
      },
    ],
  });
});

test('two verifiers, one verified and one mismatched', async () => {
  const body = await document([
    record(),
    record({
      verifier: { name: 'Bob', url: null, handle: 'bob', address: 'GBOB' },
      result: 'Mismatch',
      reasonCode: 205,
      rebuiltHash: 'b'.repeat(64),
      processedAt: '2026-12-23T12:00:00.000Z',
    }),
  ]);
  assert.equal(body.updated_at, '2026-12-23T12:00:00.000Z');
  assert.deepEqual(
    body.source_code_verifications.map((v) => [v.verifier.name, v.status, v.rebuilt_hash]),
    [
      ['@ada', 'verified', undefined],
      ['@bob', 'mismatched', 'b'.repeat(64)],
    ],
  );
});

test('a verifier that signed two methods appears twice, with the non-rebuild marked', async () => {
  const body = await document([record(), record({ method: 'Sep55Attestation' })]);
  assert.deepEqual(
    body.source_code_verifications.map((v) => [v.verifier.name, v.out_of_band]),
    [
      ['@ada', undefined],
      ['@ada', true],
    ],
  );
});

test('a source without a commit leaves source_rev out', async () => {
  for (const [sourceUri, repo] of [
    ['github:org/repo', 'https://github.com/org/repo'],
    ['https://codeload.github.com/org/repo/tar.gz/main', 'https://github.com/org/repo'],
    ['https://example.com/source.tar.gz', undefined],
  ] as const) {
    const [item] = (await document([record({ sourceUri })])).source_code_verifications;
    assert.equal(item?.source_repo, repo);
    assert.equal(item !== undefined && 'source_rev' in item, false);
  }
});

test('an unverified result has no processed_at, and an unpinned image is left out', async () => {
  const body = await document([
    record({ result: 'Unreproducible', reasonCode: 206, buildImage: 'stellar-cli:latest' }),
  ]);
  const item = body.source_code_verifications[0]!;
  assert.equal(item.status, 'unverified');
  assert.equal('processed_at' in item, false);
  assert.equal('bldimg' in item, false);
});

test('a mismatch without a rebuilt hash is served as unverified', async () => {
  const body = await document([record({ result: 'Mismatch', reasonCode: 302 })]);
  assert.equal(body.source_code_verifications[0]?.status, 'unverified');
});

test('no records, only upgrade checks and only unsigned reports are a 404 with no body', async () => {
  await assertEmpty(await call(deps([])), 404);
  await assertEmpty(await call(deps([record({ method: 'UpgradeCheck', result: 'Passed' })])), 404);
  await assertEmpty(await call(deps([record({ signed: false })], 'reported')), 404);
});

test('a bad hash gives the draft 400 body', async () => {
  for (const hash of ['nope', 'a'.repeat(63), 'A'.repeat(64)]) {
    const res = await call(deps([record()]), `${hash}.json`);
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.ok(validError(body), JSON.stringify(validError.errors));
    assert.equal(body.error, '400_invalid_wasm_hash');
  }
});

test('a path without .json is a 404', async () => {
  await assertEmpty(await call(deps([record()]), HASH), 404);
});

test('a registry failure is a 503 and a spent budget a 429, both without a body', async () => {
  const down = deps([]);
  down.verify = async () => {
    throw new Error('rpc down');
  };
  await assertEmpty(await call(down), 503);

  const limited = await call({ ...deps([record()]), limit: async () => ({ retryAfter: 7 }) });
  assert.equal(limited.headers.get('Retry-After'), '7');
  await assertEmpty(limited, 429);
});

test('HEAD has no body, OPTIONS answers the preflight, and every answer allows any origin', async () => {
  const head = await call(deps([record()]), `${HASH}.json`, 'HEAD');
  await assertEmpty(head, 200);
  const preflight = await call(deps([]), `${HASH}.json`, 'OPTIONS');
  await assertEmpty(preflight, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Methods'), 'GET, HEAD, OPTIONS');
  for (const res of [head, preflight, await call(deps([]))]) {
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  }
});
