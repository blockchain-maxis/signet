/**
 * Maps verifier `TierOutcome` values to Q-07 reason codes and on-chain
 * `Attestation` payloads (#1142).
 *
 * DRAFT NOTE: Depends on #1123 (Attestation struct), #1129 (PR #1290,
 * `ATTESTATION_REASONS`), and #1139 (`apps/verifier` scaffold).
 *
 * Field mapping:
 * | Method | `source_uri` | `source_sha256` | `build_image` | `bundle_hash` |
 * | --- | --- | --- | --- | --- |
 * | `Sep58Rebuild` | wasm SEP-58 `source_uri` (or `""`) | `hex` or `null` | `bldimg` (or `""`) | `null` |
 * | `Sep55Attestation` | `github:<owner>/<repo>` | `null` (no archive) | `""` | `null` |
 * | `OutOfBand` | archive URI or codeload URL | downloaded archive sha256 | used image | `null` |
 */

export const MAX_FIELD_BYTES = 256;

export type VerifierMethod = 'Sep58Rebuild' | 'Sep55Attestation' | 'OutOfBand';
export type VerifierVerdict = 'Verified' | 'Mismatch' | 'Unreproducible' | 'Error';

// Local mirror of #1129 (PR #1290) reason codes until @signet/types merges.
export const REASON_CODES: Readonly<Record<string, number>> = {
  source_unavailable: 101,
  build_timed_out: 102,
  internal_error: 103,
  sep58_metadata_missing: 201,
  sep58_metadata_incomplete: 202,
  build_image_not_allowed: 203,
  build_arguments_not_allowed: 204,
  rebuild_hash_mismatch: 205,
  build_failed: 206,
  sep55_attestation_not_found: 301,
  sep55_repo_mismatch: 302,
  sep55_attestation_invalid: 303,
  oob_source_hash_mismatch: 401,
  oob_rebuild_hash_mismatch: 402,
};

export interface TierEvidence {
  sourceUri?: string;
  sourceSha256?: string | null;
  buildImage?: string;
  commit?: string;
  workflow?: string;
}

export interface TierOutcome {
  method: VerifierMethod;
  verdict: VerifierVerdict;
  slug?: string;
  evidence: TierEvidence;
}

export interface AttestationPayload {
  method: VerifierMethod;
  verdict: VerifierVerdict;
  reason: number;
  source_uri: string;
  source_sha256: string | null;
  build_image: string;
  bundle_hash: null;
}

function byteLen(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

export function toAttestation(outcome: TierOutcome): AttestationPayload {
  let reason = 0;
  if (outcome.verdict !== 'Verified') {
    if (!outcome.slug) {
      throw new Error(`Non-Verified outcome (${outcome.verdict}) must carry a reason slug`);
    }
    const code = REASON_CODES[outcome.slug];
    if (code === undefined) {
      throw new Error(`Unknown reason slug: ${outcome.slug}`);
    }
    reason = code;
  }

  let source_uri = '';
  let source_sha256: string | null = null;
  let build_image = '';

  if (outcome.method === 'Sep58Rebuild') {
    source_uri = outcome.evidence.sourceUri ?? '';
    source_sha256 = outcome.evidence.sourceSha256 ?? null;
    build_image = outcome.evidence.buildImage ?? '';
  } else if (outcome.method === 'Sep55Attestation') {
    source_uri = outcome.evidence.sourceUri ?? '';
    // No archive is downloaded for SEP-55 workflow provenance.
    source_sha256 = null;
    build_image = '';
  } else {
    source_uri = outcome.evidence.sourceUri ?? '';
    source_sha256 = outcome.evidence.sourceSha256 ?? null;
    build_image = outcome.evidence.buildImage ?? '';
  }

  if (byteLen(source_uri) > MAX_FIELD_BYTES) {
    throw new RangeError(`source_uri exceeds ${MAX_FIELD_BYTES} bytes`);
  }
  if (byteLen(build_image) > MAX_FIELD_BYTES) {
    throw new RangeError(`build_image exceeds ${MAX_FIELD_BYTES} bytes`);
  }

  return {
    method: outcome.method,
    verdict: outcome.verdict,
    reason,
    source_uri,
    source_sha256,
    build_image,
    bundle_hash: null,
  };
}
