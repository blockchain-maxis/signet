/**
 * Verifier handle registration and the startup eligibility check (#1144).
 *
 * `attest` re-checks the handle on every call, so a key and handle that have
 * drifted apart would fail only at submit time, after a long rebuild. This
 * finds it out at startup.
 */

import type { VerifierConfig } from '../config.js';
import { logger } from '../logger.js';
import { createRegistryChain, type RegistryChain } from './client.js';

const FIX = 'Run `signet-verifier register` with VERIFIER_HANDLE set to a handle this key holds.';

export type Eligibility =
  { eligible: true; registeredLedger: number } | { eligible: false; reason: string };

function requireKeyAndHandle(config: VerifierConfig): { address: string; handle: string } {
  if (!config.publicKey || !config.handle || !config.attestationRegistryId) {
    throw new Error(
      'VERIFIER_SECRET_KEY, VERIFIER_HANDLE and ATTESTATION_REGISTRY_ID must all be set.',
    );
  }
  return { address: config.publicKey, handle: config.handle };
}

/** Registers, or moves the registration to, `VERIFIER_HANDLE`. Returns the tx hash. */
export async function registerVerifier(
  config: VerifierConfig,
  chain: RegistryChain = createRegistryChain(config),
): Promise<string> {
  const { address, handle } = requireKeyAndHandle(config);
  const { txHash } = await chain.registerVerifier(address, handle);
  logger.info({ address, handle, txHash }, 'verifier.registered');
  return txHash;
}

export async function checkEligibility(
  config: VerifierConfig,
  chain: RegistryChain = createRegistryChain(config),
): Promise<Eligibility> {
  const { address, handle } = requireKeyAndHandle(config);
  const no = (reason: string): Eligibility => ({ eligible: false, reason: `${reason} ${FIX}` });

  const info = await chain.getVerifier(address);
  if (!info) return no(`${address} is not a registered verifier.`);
  if (info.handle !== handle) {
    return no(`${address} is registered as "${info.handle}", not "${handle}".`);
  }
  if (info.suspended) {
    return { eligible: false, reason: `${address} is suspended by the registry admin.` };
  }
  const wallet = await chain.resolve(await chain.identityRegistry(), handle);
  if (wallet !== address) {
    return no(`The identity registry does not resolve "${handle}" to ${address}.`);
  }

  logger.info({ address, handle, registeredLedger: info.registeredLedger }, 'verifier.eligible');
  return { eligible: true, registeredLedger: info.registeredLedger };
}

/**
 * The startup gate: throws when a verifier that would submit is not eligible.
 * A dry run only warns, and skips the check when it lacks what it needs.
 */
export async function requireEligibility(
  config: VerifierConfig,
  chain?: RegistryChain,
): Promise<void> {
  if (config.dryRun && (!config.publicKey || !config.handle || !config.attestationRegistryId)) {
    return;
  }
  let result: Eligibility;
  try {
    result = await checkEligibility(config, chain);
  } catch (err) {
    if (!config.dryRun) throw err;
    result = { eligible: false, reason: err instanceof Error ? err.message : String(err) };
  }
  if (result.eligible) return;
  if (!config.dryRun) throw new Error(result.reason);
  logger.warn({ reason: result.reason }, 'verifier.not_eligible');
}
