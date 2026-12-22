/**
 * Verifier handle registration and eligibility checks.
 *
 * Stubbed against dependencies #1123, #1124, #1126, #1128 — none of which
 * exist on main yet. The shapes below are the contract surface this module
 * expects; once those dependencies land, replace the stub implementations
 * with real calls into the attestation registry client (#1128) and the
 * identity registry (#1123).
 *
 * Backlog ID: R-06 (issue #1144).
 */

export interface RegisterConfig {
  /** Address this verifier keys sign with. */
  readonly myAddress: string;
  /** Signet handle this verifier is bound to. */
  readonly handle: string;
  /** Whether this is a dry run — warns instead of exiting on failure. */
  readonly dryRun?: boolean;
}

export interface RegisterResult {
  /** Transaction hash of the registration. */
  readonly txHash: string;
}

/** Outcome of an eligibility check. */
export interface EligibilityResult {
  readonly eligible: boolean;
  /** Human-readable reason when not eligible, naming the failing check. */
  readonly reason?: string;
  /** The registry address, when resolved. */
  readonly identityRegistry?: string;
  /** Ledger at which the verifier was registered. */
  readonly registeredLedger?: number;
}

/** Stub for the #1128 client method `register_verifier`. */
async function callRegisterVerifier(
  config: RegisterConfig,
): Promise<RegisterResult> {
  // #1128: replace with real call through the attestation registry client:
  //   const txHash = await attestationRegistry.registerVerifier(
  //     config.myAddress, config.handle
  //   );
  if (!config.myAddress || !config.handle) {
    throw new Error('registerVerifier: myAddress and handle are required');
  }
  return { txHash: '0xstub-tx-hash' };
}

/** Stub for the #1126 client method `get_verifier`. */
async function callGetVerifier(config: RegisterConfig): Promise<{
  readonly registered?: boolean;
  readonly handle?: string;
  readonly suspended?: boolean;
  readonly registeredLedger?: number;
}> {
  // #1126: replace with real call through the attestation registry client:
  //   const info = await attestationRegistry.getVerifier(config.myAddress);
  return {
    registered: false,
    handle: undefined,
    suspended: false,
    registeredLedger: undefined,
  };
}

/** Stub for simulating the identity registry's `resolve(handle)`. */
async function simulateResolveHandle(
  config: RegisterConfig,
): Promise<string | null> {
  // #1123 / #1128: replace with real call:
  //   const registryId = await attestationRegistry.identityRegistry();
  //   return await identityRegistry.resolve(config.handle);
  return null;
}

/**
 * Register this verifier's handle on-chain.
 *
 * Re-registering is allowed and moves the handle (#1124).
 * Returns the transaction hash.
 */
export async function registerVerifier(
  config: RegisterConfig,
): Promise<RegisterResult> {
  return callRegisterVerifier(config);
}

/**
 * Check that this verifier is eligible to attest.
 *
 * 1. `get_verifier(me)` must return a record.
 * 2. Its handle must equal `VERIFIER_HANDLE`.
 * 3. It must not be suspended.
 * 4. Simulating `resolve(handle)` must return `me`.
 *
 * @throws Exit code 1 with a message naming `register` when not eligible
 *   (unless dryRun is set, which only warns).
 */
export async function checkEligibility(
  config: RegisterConfig,
): Promise<EligibilityResult> {
  const info = await callGetVerifier(config);

  // Check 1: verifier is registered.
  if (!info.registered) {
    const reason =
      'verifier not registered: run `signet-verifier register` to bind this key to its handle';
    if (config.dryRun) {
      console.warn(`verify.register: ${reason}`);
      return { eligible: false, reason };
    }
    console.error(reason);
    process.exitCode = 1;
    return { eligible: false, reason };
  }

  // Check 2: the registered handle matches VERIFIER_HANDLE.
  if (info.handle !== config.handle) {
    const reason =
      `verifier registered under another handle (${info.handle ?? '<none>'}); ` +
      `expected ${config.handle}: run \`signet-verifier register\` to rebind`;
    if (config.dryRun) {
      console.warn(`verify.register: ${reason}`);
      return { eligible: false, reason };
    }
    console.error(reason);
    process.exitCode = 1;
    return { eligible: false, reason };
  }

  // Check 3: not suspended.
  if (info.suspended) {
    const reason = 'verifier is suspended: run `signet-verifier register` to re-bind';
    if (config.dryRun) {
      console.warn(`verify.register: ${reason}`);
      return { eligible: false, reason };
    }
    console.error(reason);
    process.exitCode = 1;
    return { eligible: false, reason };
  }

  // Check 4: identity registry's resolve(handle) returns me.
  const resolved = await simulateResolveHandle(config);
  if (resolved !== config.myAddress) {
    const reason =
      `identity registry resolve(${config.handle}) returned ${resolved ?? '<none>'}; ` +
      `expected ${config.myAddress}: run \`signet-verifier register\` to fix the binding`;
    if (config.dryRun) {
      console.warn(`verify.register: ${reason}`);
      return { eligible: false, reason };
    }
    console.error(reason);
    process.exitCode = 1;
    return { eligible: false, reason };
  }

  // All checks pass.
  console.info(
    `verifier.eligible address=${config.myAddress} ` +
      `handle=${config.handle} ` +
      `registeredLedger=${info.registeredLedger ?? 'unknown'}`,
  );
  return {
    eligible: true,
    identityRegistry: undefined,
    registeredLedger: info.registeredLedger,
  };
}
