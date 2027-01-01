/**
 * Pure view model for `/verify/{address}` (#1163).
 *
 * Takes the #1161 verification payload and the #1162 provenance payload shapes.
 */

export const VERDICT_FIXED_DISCLAIMER =
  'Matching source shows where the code came from, not that it is safe.';

export type VerdictMethod = 'Sep58Rebuild' | 'Sep55Attestation' | 'OutOfBand' | 'UpgradeCheck';
export type VerdictResult =
  'Verified' | 'Mismatch' | 'Unreproducible' | 'Error' | 'Passed' | 'Failed';

export interface VerdictAttestation {
  signed: boolean;
  method: VerdictMethod;
  result: VerdictResult;
  sourceRepo: string | null;
  reason?: { slug: string } | null;
}

export interface VerdictVerifyPayload {
  wasmHash: string;
  attestations: readonly VerdictAttestation[];
}

export interface VerdictProvenancePayload {
  network: string;
  currentWasmHash: string | null;
}

export interface VerdictViewModel {
  headline: string;
  explanation: string;
  disclaimer: string;
  wasmHash: string | null;
  network: string | null;
}

const METHOD_RANK: Record<VerdictMethod, number> = {
  Sep58Rebuild: 3,
  OutOfBand: 2,
  Sep55Attestation: 1,
  UpgradeCheck: 0,
};

/** For when no verification source could be asked: it makes no claim either way. */
export function buildUnavailableModel(wasmHash: string | null): VerdictViewModel {
  return {
    headline: 'Signet cannot check this yet',
    explanation: 'No verification source is available for this lookup, so nothing was checked.',
    disclaimer: VERDICT_FIXED_DISCLAIMER,
    wasmHash,
    network: null,
  };
}

export function buildVerdictModel(
  verify: VerdictVerifyPayload | null,
  provenance: VerdictProvenancePayload | null = null,
): VerdictViewModel {
  const wasmHash = verify?.wasmHash ?? provenance?.currentWasmHash ?? null;
  const network = provenance?.network ?? null;
  const signed = (verify?.attestations ?? []).filter(
    (a) => a.signed && a.method !== 'UpgradeCheck',
  );

  if (signed.length === 0) {
    return {
      headline: 'No verifier has checked this code yet',
      explanation: 'No signed on-chain attestation exists for this bytecode.',
      disclaimer: VERDICT_FIXED_DISCLAIMER,
      wasmHash,
      network,
    };
  }

  const hasVerified = signed.some((a) => a.result === 'Verified');
  const hasMismatch = signed.some((a) => a.result === 'Mismatch');

  if (hasVerified && hasMismatch) {
    return {
      headline: 'Signed checks disagree',
      explanation: 'Different signed records reached conflicting results for this bytecode.',
      disclaimer: VERDICT_FIXED_DISCLAIMER,
      wasmHash,
      network,
    };
  }

  if (hasMismatch) {
    return {
      headline: 'Rebuilt from the claimed source, but it does not match the live code',
      explanation: 'A signed check found bytes that differ from the deployed bytecode.',
      disclaimer: VERDICT_FIXED_DISCLAIMER,
      wasmHash,
      network,
    };
  }

  if (hasVerified) {
    const verified = signed
      .filter((a) => a.result === 'Verified')
      .sort((a, b) => METHOD_RANK[b.method] - METHOD_RANK[a.method]);
    const strongest = verified[0]!;

    if (strongest.method === 'Sep58Rebuild') {
      return {
        headline: 'Rebuilt from source and matched the live code',
        explanation: 'A signed SEP-58 rebuild matched the deployed bytecode hash.',
        disclaimer: VERDICT_FIXED_DISCLAIMER,
        wasmHash,
        network,
      };
    }
    if (strongest.method === 'OutOfBand') {
      return {
        headline: 'Source submitted separately and rebuilt to match',
        explanation: 'A verifier rebuilt submitted source bytes and matched the live code.',
        disclaimer: VERDICT_FIXED_DISCLAIMER,
        wasmHash,
        network,
      };
    }
    const repo =
      strongest.sourceRepo?.replace('https://github.com/', '') ?? 'the claimed repository';
    return {
      headline: `Built by a GitHub workflow in ${repo}. Not independently rebuilt`,
      explanation:
        'GitHub signed a record saying this repository produced this exact code. Signet checked that signature.',
      disclaimer: VERDICT_FIXED_DISCLAIMER,
      wasmHash,
      network,
    };
  }

  // The verifier failing is not a finding about the code (#1165).
  if (signed.every((a) => a.result === 'Error')) {
    return {
      headline: 'The verifier hit an error and reached no verdict',
      explanation: 'The check did not finish, so it says nothing about this bytecode.',
      disclaimer: VERDICT_FIXED_DISCLAIMER,
      wasmHash,
      network,
    };
  }

  if (signed.every((a) => a.reason?.slug === 'sep58_metadata_missing')) {
    return {
      headline: 'This code does not say where it came from',
      explanation:
        'A verifier looked and found no build information inside it, so there was no source to check.',
      disclaimer: VERDICT_FIXED_DISCLAIMER,
      wasmHash,
      network,
    };
  }

  return {
    headline: 'Could not be rebuilt',
    explanation: 'Signed checks could not reproduce or complete verification for this bytecode.',
    disclaimer: VERDICT_FIXED_DISCLAIMER,
    wasmHash,
    network,
  };
}
