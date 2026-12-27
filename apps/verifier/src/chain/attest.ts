/**
 * Signs and submits one attestation with the verifier's own key (#1143).
 *
 * This is the write that makes a verdict an on-chain transaction signed by a
 * named verifier. The contract keeps one record per (wasm hash, verifier,
 * method), so a verdict it already holds is not signed again. That check runs
 * on every attempt, which also makes a retry safe: if the first transaction
 * landed after all, the second attempt finds its record and sends nothing.
 *
 * Only the tx hash, the wasm hash, the method, the verdict and the slug are
 * logged. The secret, the signed envelope and the auth entries never are.
 */

import type { Attestation } from '@signet/attestation-registry-client';
import { ATTESTATION_ERROR_MESSAGES, reasonByCode } from '@signet/types';

import type { VerifierConfig } from '../config.js';
import { logger } from '../logger.js';
import { StopWorkerError, TerminalJobError } from '../queue/errors.js';
import { withRetry, type RetryOptions } from '../retry.js';
import { contractErrorOf, createRegistryChain, type RegistryChain } from './client.js';

export type AttestOutcome =
  | { status: 'submitted'; txHash: string; ledger: number }
  /** The registry already holds this exact verdict from this verifier. */
  | { status: 'unchanged' }
  | { status: 'dry_run' };

export interface AttestDeps {
  chain?: RegistryChain;
  retry?: RetryOptions;
}

const hex = (bytes: Buffer | null | undefined): string | null =>
  bytes ? Buffer.from(bytes).toString('hex') : null;

/** The attestation as plain JSON, with its hashes as hex. */
export function attestationJson(att: Attestation): Record<string, unknown> {
  return {
    wasmHash: hex(att.wasm_hash),
    method: att.method.tag,
    verdict: att.result.tag,
    reason: att.reason,
    sourceUri: att.source_uri,
    sourceSha256: hex(att.source_sha256),
    buildImage: att.build_image,
    bundleHash: hex(att.bundle_hash),
  };
}

function sameVerdict(a: Attestation, b: Attestation): boolean {
  return (
    a.result.tag === b.result.tag &&
    a.reason === b.reason &&
    a.source_uri === b.source_uri &&
    hex(a.source_sha256) === hex(b.source_sha256) &&
    a.build_image === b.build_image
  );
}

/** Turns a contract refusal into what the worker should do about it. */
function refusal(err: unknown, att: Attestation, fields: Record<string, unknown>): unknown {
  const refused = contractErrorOf(err);
  if (!refused) return err;
  const detail = ATTESTATION_ERROR_MESSAGES[refused.code] ?? refused.message;
  switch (refused.errorName) {
    case 'HandleNotBound':
    case 'VerifierNotRegistered':
    case 'VerifierSuspended':
      logger.error({ ...fields, error: refused.errorName, detail }, 'verifier.not_eligible');
      return new StopWorkerError(detail, { cause: refused });
    case 'TooManyVerifiers':
      logger.warn({ ...fields, detail }, 'attest.hash_full');
      return new TerminalJobError(detail, { cause: refused });
    case 'InvalidReason':
    case 'VerdictNotAllowed':
    case 'BundleHashRequired':
    case 'FieldTooLong':
      // outcome.ts built something the contract never accepts: a bug here.
      logger.error(
        { error: refused.errorName, detail, attestation: attestationJson(att) },
        'attest.invalid',
      );
      return new TerminalJobError(detail, { cause: refused });
    default:
      return refused;
  }
}

/** Submits `att`, unless this is a dry run or the registry already holds it. */
export async function submitAttestation(
  att: Attestation,
  config: VerifierConfig,
  deps: AttestDeps = {},
): Promise<AttestOutcome> {
  const { publicKey } = config;
  if (config.dryRun || !publicKey) {
    logger.info({ submitted: false, attestation: attestationJson(att) }, 'attest.dry_run');
    return { status: 'dry_run' };
  }

  const chain = deps.chain ?? createRegistryChain(config);
  const wasmHash = att.wasm_hash.toString('hex');
  const fields = {
    wasmHash,
    method: att.method.tag,
    verdict: att.result.tag,
    slug: reasonByCode(att.reason)?.slug ?? null,
  };

  try {
    return await withRetry(
      async (): Promise<AttestOutcome> => {
        const held = await chain.getBy(wasmHash, publicKey, att.method.tag);
        if (held && sameVerdict(held, att)) {
          logger.info(fields, 'attest.unchanged');
          return { status: 'unchanged' };
        }
        const { txHash, ledger } = await chain.attest(publicKey, att);
        logger.info({ ...fields, txHash, ledger }, 'attest.submitted');
        return { status: 'submitted', txHash, ledger };
      },
      { label: 'attest', ...deps.retry },
    );
  } catch (err) {
    throw refusal(err, att, fields);
  }
}
