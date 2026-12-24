import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GENERIC_CARD_TITLE,
  countSignedVerifiers,
  selectCardText,
  verifyPageMetadata,
  type CardAttestation,
  type CardInput,
} from './card-text.ts';
import { cardInputFromResult, clearCardCache, loadCardInput } from './card-data.ts';
import type { VerificationResponse, VerifyResult } from '../verification/verify.ts';

const HASH = 'c'.repeat(64);
const CONTRACT = 'CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE';
// Nothing on the card may read as an endorsement.
const FORBIDDEN = /approved|safe|audited|score|trusted|✓|✔/i;

function att(over: Partial<CardAttestation> = {}): CardAttestation {
  return {
    signed: true,
    method: 'Sep58Rebuild',
    result: 'Verified',
    sourceRepo: null,
    verifierAddress: 'GVERIFIERONE',
    ...over,
  };
}

function loaded(attestations: CardAttestation[], deployerHandle: string | null = null): CardInput {
  return { kind: 'loaded', wasmHash: HASH, attestations, deployerHandle };
}

function assertClean(text: ReturnType<typeof selectCardText>) {
  for (const value of Object.values(text)) {
    if (typeof value === 'string') assert.equal(FORBIDDEN.test(value), false, value);
  }
}

test('verified: the page headline, the short address, the deployer and the signer count', () => {
  const text = selectCardText(
    CONTRACT,
    loaded([att(), att({ verifierAddress: 'GVERIFIERTWO', method: 'Sep55Attestation' })], 'alice'),
  );
  assert.deepEqual(text, {
    kind: 'verdict',
    headline: 'Rebuilt from source and matched the live code',
    address: 'CA3D5KRY...YQGAXE',
    deployedBy: 'deployed by @alice',
    signedVerifiers: '2 signed verifiers',
  });
  assertClean(text);
});

test('mismatch: says the rebuild did not match, and no deployer line when none is bound', () => {
  const text = selectCardText(CONTRACT, loaded([att({ result: 'Mismatch' })]));
  assert.equal(text.kind, 'verdict');
  if (text.kind !== 'verdict') return;
  assert.equal(
    text.headline,
    'Rebuilt from the claimed source, but it does not match the live code',
  );
  assert.equal(text.deployedBy, null);
  assert.equal(text.signedVerifiers, '1 signed verifier');
  assertClean(text);
});

test('no attestation: a loaded answer with nothing signed says so, it is not the generic card', () => {
  const text = selectCardText(HASH, loaded([att({ signed: false })]));
  assert.equal(text.kind, 'verdict');
  if (text.kind !== 'verdict') return;
  assert.equal(text.headline, 'No verifier has checked this code yet');
  assert.equal(text.signedVerifiers, 'No signed verifiers yet');
  assertClean(text);
});

test('unavailable: the generic card, with no verdict and no address', () => {
  const text = selectCardText(CONTRACT, { kind: 'unavailable' });
  assert.equal(text.kind, 'generic');
  if (text.kind !== 'generic') return;
  assert.equal(text.title, GENERIC_CARD_TITLE);
  assert.equal(JSON.stringify(text).includes('CA3D'), false);
  assertClean(text);
});

test('signed verifiers are counted once each, and upgrade checks are not verdicts', () => {
  assert.equal(
    countSignedVerifiers([
      att(),
      att({ method: 'Sep55Attestation' }),
      att({ verifierAddress: 'GVERIFIERTWO', signed: false }),
      att({ verifierAddress: 'GVERIFIERTHREE', method: 'UpgradeCheck', result: 'Passed' }),
    ]),
    1,
  );
});

test('metadata: the title names the short address, the description is the headline', () => {
  assert.deepEqual(verifyPageMetadata(CONTRACT, loaded([att()])), {
    title: 'CA3D5KRY...YQGAXE · source check · Signet',
    description: 'Rebuilt from source and matched the live code',
  });
  const generic = verifyPageMetadata(CONTRACT, { kind: 'unavailable' });
  assert.equal(generic.title, 'CA3D5KRY...YQGAXE · source check · Signet');
  assert.match(generic.description, /^Check who built a Stellar contract\./);
});

function response(over: Partial<VerificationResponse> = {}): VerificationResponse {
  return {
    wasmHash: HASH,
    schemaVersion: '1.0',
    updatedAt: null,
    registry: { contractId: CONTRACT, network: 'testnet' },
    status: 'verified',
    attestations: [],
    upgradeChecks: [],
    queriedVerifiers: [],
    failedVerifiers: [],
    unverifiedReasons: [],
    ...over,
  };
}

test('a loader answer becomes card input only when it is complete', () => {
  assert.deepEqual(cardInputFromResult({ ok: true, data: response({ registry: null }) }), {
    kind: 'unavailable',
  });
  const down: VerifyResult = {
    ok: false,
    status: 503,
    reason: 'onchain_unavailable',
    data: response(),
  };
  assert.deepEqual(cardInputFromResult(down), { kind: 'unavailable' });
  const input = cardInputFromResult({ ok: true, data: response() });
  assert.deepEqual(input, {
    kind: 'loaded',
    wasmHash: HASH,
    attestations: [],
    deployerHandle: null,
  });
});

test('the card loader caches per hash, never throws, and leaves contract IDs unavailable', async () => {
  clearCardCache();
  let calls = 0;
  const ok = async () => {
    calls++;
    return { ok: true as const, data: response() };
  };
  assert.equal((await loadCardInput(HASH, { loadVerification: ok, now: () => 0 })).kind, 'loaded');
  await loadCardInput(HASH.toUpperCase(), { loadVerification: ok, now: () => 30_000 });
  assert.equal(calls, 1);
  await loadCardInput(HASH, { loadVerification: ok, now: () => 61_000 });
  assert.equal(calls, 2);

  clearCardCache();
  const boom = async (): Promise<VerifyResult> => {
    throw new Error('registry timeout');
  };
  assert.deepEqual(await loadCardInput(HASH, { loadVerification: boom }), { kind: 'unavailable' });

  let contractCalls = 0;
  const count = async () => {
    contractCalls++;
    return { ok: true as const, data: response() };
  };
  assert.deepEqual(await loadCardInput(CONTRACT, { loadVerification: count }), {
    kind: 'unavailable',
  });
  assert.equal(contractCalls, 0);
});
