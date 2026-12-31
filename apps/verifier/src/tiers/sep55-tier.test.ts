import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { commitFromBundle, runSep55Tier } from './sep55-tier';

const REPO = 'blend-capital/blend-contracts-v2';
const HASH = 'a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e';
const bundle: unknown = JSON.parse(
  readFileSync(new URL('./testdata/blend-pool-v2.0.0.sigstore.json', import.meta.url), 'utf8'),
);
const github = (status: number, bundles: unknown[] = []) =>
  (async () =>
    new Response(JSON.stringify({ attestations: bundles.map((b) => ({ bundle: b })) }), {
      status,
    })) as typeof fetch;

test('a real bundle is Verified, with the commit from its signed statement', async () => {
  const outcome = await runSep55Tier(HASH, `github:${REPO}`, { fetcher: github(200, [bundle]) });
  assert.ok(outcome && outcome.verdict === 'Verified');
  assert.equal(outcome.evidence.sourceUri, `github:${REPO}`);
  assert.equal(outcome.evidence.commit, 'c19abee5b9be4f49e0cda9057e87d343e5dcc095');
});

test('a real bundle does not vouch for another wasm', async () => {
  const outcome = await runSep55Tier('0'.repeat(64), `github:${REPO}`, {
    fetcher: github(200, [bundle]),
  });
  assert.ok(outcome && outcome.verdict === 'Mismatch');
  assert.equal(outcome.slug, 'sep55_attestation_invalid');
});

test('a real bundle does not vouch for another repository', async () => {
  const outcome = await runSep55Tier(HASH, 'github:someone/else', {
    fetcher: github(200, [bundle]),
  });
  assert.equal(outcome?.verdict, 'Mismatch');
});

test('one good bundle is enough, whatever else GitHub returns', async () => {
  const outcome = await runSep55Tier(HASH, `github:${REPO}`, {
    fetcher: github(200, [null, bundle]),
  });
  assert.equal(outcome?.verdict, 'Verified');
});

test('a bundle that cannot be checked is no conclusion, never a verdict', async () => {
  const outcome = await runSep55Tier(HASH, `github:${REPO}`, { fetcher: github(200, [null]) });
  assert.equal(outcome?.verdict, 'unknown');
});

test('the signature is checked even when the env turns the check off', async () => {
  process.env.VERIFIER_SEP55_REQUIRE_SIGNATURE = 'false';
  try {
    const outcome = await runSep55Tier('0'.repeat(64), `github:${REPO}`, {
      fetcher: github(200, [bundle]),
    });
    assert.equal(outcome?.verdict, 'Mismatch');
  } finally {
    delete process.env.VERIFIER_SEP55_REQUIRE_SIGNATURE;
  }
});

test('no repository, no attestation and an outage are three different answers', async () => {
  assert.equal(await runSep55Tier(HASH, undefined), null);
  const missing = await runSep55Tier(HASH, `github:${REPO}`, { fetcher: github(404) });
  assert.ok(missing && missing.verdict === 'Unreproducible');
  assert.equal(missing.slug, 'sep55_attestation_not_found');
  const limited = await runSep55Tier(HASH, `github:${REPO}`, { fetcher: github(429) });
  assert.equal(limited?.verdict, 'unknown');
});

test('the commit is only read for the repository that was checked', () => {
  assert.equal(commitFromBundle(bundle, 'someone/else'), undefined);
  assert.equal(commitFromBundle({}, REPO), undefined);
});
