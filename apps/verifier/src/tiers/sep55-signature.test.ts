import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';

import {
  fulcioExtension,
  parseWorkflowIdentity,
  requireSignatureFromEnv,
  SEP55_SIGNATURE_SLUG,
  verifySep55Signature,
} from './sep55-signature.ts';

// A real SEP-55 attestation: Blend's pool v2.0.0 wasm, built by
// stellar-expert/soroban-build-workflow from blend-capital/blend-contracts-v2
// at refs/tags/v2.0.0. Recorded with `gh attestation download pool_v2.0.0.wasm
// -R blend-capital/blend-contracts-v2`; the wasm is the v2.0.0_pool_cli22.0.1
// release asset.
const BUNDLE = JSON.parse(
  readFileSync(new URL('./testdata/blend-pool-v2.0.0.sigstore.json', import.meta.url), 'utf8'),
) as {
  dsseEnvelope: { payload: string; signatures: { sig: string }[] };
  verificationMaterial: { certificate: { rawBytes: string } };
};
const ROOT = JSON.parse(
  readFileSync(new URL('./sigstore-trusted-root.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;
const WASM_HASH = 'a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e';
const REPO = 'blend-capital/blend-contracts-v2';

// Verification must not touch the network. Any fetch fails the test.
const realFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = (() => {
    throw new Error('network access during a signature check');
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
});

const check = (bundle: unknown, over: Partial<Parameters<typeof verifySep55Signature>[1]> = {}) =>
  verifySep55Signature(bundle, {
    repo: REPO,
    wasmHash: WASM_HASH,
    requireSignature: true,
    ...over,
  });

test('the recorded bundle verifies offline and names its signer and build', () => {
  const out = check(BUNDLE);
  assert.equal(out.verdict, 'Verified');
  assert.deepEqual(out.evidence, {
    signature: 'verified',
    signerRepo: 'stellar-expert/soroban-build-workflow',
    workflow: '.github/workflows/release.yml',
    ref: 'refs/heads/main',
    buildConfig:
      'https://github.com/blend-capital/blend-contracts-v2/.github/workflows/release.yml@refs/tags/v2.0.0',
    sourceRef: 'refs/tags/v2.0.0',
    rekorLogIndex: '196865781',
  });
});

test('source_repo is compared without case, as GitHub does', () => {
  assert.equal(check(BUNDLE, { repo: 'Blend-Capital/Blend-Contracts-V2' }).verdict, 'Verified');
});

test('one flipped byte of the DSSE signature is attestation_signature_invalid', () => {
  const bundle = structuredClone(BUNDLE);
  const sig = Buffer.from(bundle.dsseEnvelope.signatures[0]!.sig, 'base64');
  sig[10] = (sig[10] as number) ^ 1;
  bundle.dsseEnvelope.signatures[0]!.sig = sig.toString('base64');
  const out = check(bundle);
  assert.equal(out.verdict === 'Mismatch' && out.slug, SEP55_SIGNATURE_SLUG);
  assert.equal(out.evidence.signature, 'invalid');
});

test('a statement edited to name another wasm is attestation_signature_invalid', () => {
  const bundle = structuredClone(BUNDLE);
  const statement = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, 'base64').toString('utf8'));
  statement.subject[0].digest.sha256 = 'c'.repeat(64);
  bundle.dsseEnvelope.payload = Buffer.from(JSON.stringify(statement)).toString('base64');
  const out = check(bundle, { wasmHash: 'c'.repeat(64) });
  assert.equal(out.verdict === 'Mismatch' && out.slug, SEP55_SIGNATURE_SLUG);
});

test('a certificate for another repo is attestation_signature_invalid', () => {
  const out = check(BUNDLE, { repo: 'acme/token' });
  assert.equal(out.verdict === 'Mismatch' && out.slug, SEP55_SIGNATURE_SLUG);
  assert.match(out.evidence.reason ?? '', /blend-capital\/blend-contracts-v2, not acme\/token/);
});

test('the reusable workflow repo in the SAN is not mistaken for the source repo', () => {
  const out = check(BUNDLE, { repo: 'stellar-expert/soroban-build-workflow' });
  assert.equal(out.verdict, 'Mismatch');
});

test('a certificate from another OIDC issuer is attestation_signature_invalid', () => {
  const out = check(BUNDLE, { issuer: 'https://token.actions.example.com' });
  assert.equal(out.verdict === 'Mismatch' && out.slug, SEP55_SIGNATURE_SLUG);
  assert.match(out.evidence.reason ?? '', /UNTRUSTED_SIGNER_ERROR/);
});

test('a valid bundle for another wasm is attestation_signature_invalid', () => {
  const out = check(BUNDLE, { wasmHash: 'b'.repeat(64) });
  assert.equal(out.verdict === 'Mismatch' && out.slug, SEP55_SIGNATURE_SLUG);
  assert.match(out.evidence.reason ?? '', /does not name/);
});

test('a bundle the trust root cannot judge is an Error, never Verified', () => {
  for (const root of [
    { ...ROOT, certificateAuthorities: [] },
    { ...ROOT, tlogs: [] },
  ]) {
    assert.equal(check(BUNDLE, { trustedRoot: root }).verdict, 'Error');
  }
  assert.equal(check(null).verdict, 'Error');
  assert.equal(check({ mediaType: 'nonsense' }).verdict, 'Error');
  assert.equal(check(BUNDLE, { trustedRoot: { nonsense: true } }).verdict, 'Error');
});

test('with the flag off, nothing is checked and the evidence says so', () => {
  const out = check({ not: 'a bundle' }, { requireSignature: false });
  assert.deepEqual(out, { verdict: 'NotChecked', evidence: { signature: 'not_checked' } });
  assert.equal(requireSignatureFromEnv({}), true);
  assert.equal(requireSignatureFromEnv({ VERIFIER_SEP55_REQUIRE_SIGNATURE: 'true' }), true);
  assert.equal(requireSignatureFromEnv({ VERIFIER_SEP55_REQUIRE_SIGNATURE: 'false' }), false);
  assert.equal(requireSignatureFromEnv({ VERIFIER_SEP55_REQUIRE_SIGNATURE: ' FALSE ' }), false);
  assert.equal(requireSignatureFromEnv({ VERIFIER_SEP55_REQUIRE_SIGNATURE: '0' }), false);
});

test('parsing workflow identities and Fulcio extensions', () => {
  assert.deepEqual(
    parseWorkflowIdentity('https://github.com/o/r/.github/workflows/a.yml@refs/tags/v1'),
    {
      repo: 'o/r',
      workflow: '.github/workflows/a.yml',
      ref: 'refs/tags/v1',
    },
  );
  assert.equal(
    parseWorkflowIdentity('https://gitlab.com/o/r/.github/workflows/a.yml@main'),
    undefined,
  );
  const id = [1, 3, 6, 1, 4, 1, 57264, 1, 12];
  const long = 'x'.repeat(200);
  const der = (s: string) => {
    const b = Buffer.from(s, 'utf8');
    return Buffer.concat([
      Buffer.from(b.length < 128 ? [0x0c, b.length] : [0x0c, 0x81, b.length]),
      b,
    ]);
  };
  assert.equal(
    fulcioExtension([{ oid: { id }, value: der('https://github.com/o/r') }], id),
    'https://github.com/o/r',
  );
  assert.equal(fulcioExtension([{ oid: { id }, value: der(long) }], id), long);
  assert.equal(
    fulcioExtension([{ oid: { id }, value: Buffer.from([0x04, 1, 0x41]) }], id),
    undefined,
  );
  assert.equal(
    fulcioExtension([{ oid: { id }, value: Buffer.from([0x0c, 5, 0x41]) }], id),
    undefined,
  );
  assert.equal(fulcioExtension([], id), undefined);
});
