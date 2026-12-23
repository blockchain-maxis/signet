/**
 * Tests for verifier registration and eligibility checks.
 *
 * Uses stubbed simulations — will be wired to real contract clients once
 * #1123, #1124, #1126, #1128 land.
 *
 * Run with: `pnpm --filter @signet/verifier test`
 */

import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  registerVerifier,
  checkEligibility,
  type RegisterConfig,
} from './register.ts';

const baseConfig = {
  myAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
  handle: 'my-verifier',
};

describe('verifier registration', () => {
  it('registerVerifier returns a tx hash on success', async () => {
    const result = await registerVerifier(baseConfig);
    assert.equal(result.txHash, '0xstub-tx-hash');
  });

  it('registerVerifier throws when myAddress is missing', async () => {
    await assert.rejects(
      registerVerifier({ ...baseConfig, myAddress: '' }),
      /myAddress and handle are required/,
    );
  });

  it('registerVerifier throws when handle is missing', async () => {
    await assert.rejects(
      registerVerifier({ ...baseConfig, handle: '' }),
      /myAddress and handle are required/,
    );
  });
});

describe('checkEligibility', () => {
  it('fails with exit code 1 and names `register` when not registered', async () => {
    process.exitCode = 0;
    const result = await checkEligibility(baseConfig);
    assert.equal(result.eligible, false);
    assert.ok(result.reason?.includes('signet-verifier register'));
    assert.equal(process.exitCode, 1);
  });

  it('fails in dryRun mode with a warning instead of exit code 1', async () => {
    process.exitCode = 0;
    const warn = mock.fn();
    const origWarn = console.warn;
    console.warn = warn as typeof console.warn;
    const result = await checkEligibility({ ...baseConfig, dryRun: true });
    console.warn = origWarn;
    assert.equal(result.eligible, false);
    assert.equal(process.exitCode, 0);
    assert.ok(warn.mock.callCount() > 0);
  });
});
