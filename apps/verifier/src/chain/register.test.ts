import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { VerifierConfig } from '../config.js';
import type { RegistryChain, VerifierRegistration } from './client.js';
import { checkEligibility, registerVerifier, requireEligibility } from './register.js';

const ME = `G${'A'.repeat(55)}`;
const config = {
  publicKey: ME,
  handle: 'alice',
  attestationRegistryId: `C${'A'.repeat(55)}`,
  dryRun: false,
} as VerifierConfig;
const registered = { handle: 'alice', registeredLedger: 7, suspended: false };

function chain(info: VerifierRegistration | null, wallet: string | null = ME): RegistryChain {
  return {
    getVerifier: async () => info,
    identityRegistry: async () => 'CID',
    resolve: async () => wallet,
    registerVerifier: async () => ({ txHash: 'abc', ledger: 8 }),
    getBy: async () => null,
    attest: async () => ({ txHash: '', ledger: 0 }),
  };
}

const failure = async (c: RegistryChain) => {
  const result = await checkEligibility(config, c);
  assert.equal(result.eligible, false);
  return result.eligible ? '' : result.reason;
};

test('not registered names the register command', async () => {
  assert.match(await failure(chain(null)), /signet-verifier register/);
  await assert.rejects(requireEligibility(config, chain(null)), /register/);
});

test('another handle, a suspension and another wallet each fail', async () => {
  assert.match(await failure(chain({ ...registered, handle: 'bob' })), /"bob"/);
  assert.match(await failure(chain({ ...registered, suspended: true })), /suspended/);
  assert.match(await failure(chain(registered, `G${'B'.repeat(55)}`)), /does not resolve/);
});

test('all checks passing is eligible', async () => {
  const result = await checkEligibility(config, chain(registered));
  assert.deepEqual(result, { eligible: true, registeredLedger: 7 });
});

test('a dry run only warns', async () => {
  await requireEligibility({ ...config, dryRun: true }, chain(null));
});

test('register returns the transaction hash', async () => {
  assert.equal(await registerVerifier(config, chain(null)), 'abc');
});
