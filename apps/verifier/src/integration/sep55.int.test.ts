import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkSep55 } from '../tiers/sep55.js';

// Asks the real GitHub API about the wasm in #1145's recorded attestation.
const token = process.env.VERIFIER_GITHUB_TOKEN;
const skip =
  process.env.VERIFIER_INTEGRATION !== '1'
    ? 'set VERIFIER_INTEGRATION=1'
    : !token && 'set VERIFIER_GITHUB_TOKEN';

const REPO = 'blend-capital/blend-contracts-v2';

function recordedWasmHash(): string {
  const bundle = JSON.parse(
    readFileSync(
      new URL('../tiers/testdata/blend-pool-v2.0.0.sigstore.json', import.meta.url),
      'utf8',
    ),
  ) as { dsseEnvelope: { payload: string } };
  const statement = JSON.parse(
    Buffer.from(bundle.dsseEnvelope.payload, 'base64').toString('utf8'),
  ) as { subject: [{ digest: { sha256: string } }] };
  return statement.subject[0].digest.sha256;
}

test('GitHub still attests the recorded wasm', { skip }, async () => {
  const result = await checkSep55(
    recordedWasmHash(),
    { source_repo: `github:${REPO}` },
    { token },
  );
  assert.equal(result.verdict, 'attested', JSON.stringify(result));
  assert.equal(result.repo, REPO);
  assert.ok(result.attestations >= 1);
});

test('GitHub has no attestation for an unknown hash', { skip }, async () => {
  assert.deepEqual(
    await checkSep55('0'.repeat(64), { source_repo: `github:${REPO}` }, { token }),
    { verdict: 'unreproducible', reason: 'no_attestation' },
  );
});
