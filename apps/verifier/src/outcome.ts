/**
 * Maps verifier `TierOutcome` values to Q-07 reason codes (`@signet/types`)
 * and on-chain `Attestation` structs (`@signet/attestation-registry-client`) (#1142).
 *
 * Field mapping:
 * | Method | `source_uri` | `source_sha256` | `build_image` | `bundle_hash` |
 * | --- | --- | --- | --- | --- |
 * | `Sep58Rebuild` | wasm SEP-58 `source_uri` (or `""` when content-addressed) | `Some(source_sha256)` (`None` when absent, e.g. no SEP-58 meta) | `bldimg` (or `""` when absent) | `None` |
 * | `Sep55Attestation` | `github:<owner>/<repo>` (or `@<40-hex commit>` when provided) | `None` (no archive is downloaded) | `""` | `None` |
 * | `OutOfBand` | downloaded archive URI or `https://codeload.github.com/<owner>/<repo>/tar.gz/<commit>` | `Some(sha256 of downloaded bytes)` | image used to rebuild | `None` |
 *
 * For `Sep55Attestation`, workflow metadata stays in `evidence` and the
 * `verify.result` log line; no archive is fetched so `source_sha256` is always `None`.
 */

import { reasonBySlug } from '@signet/types';
import type { Attestation } from '@signet/attestation-registry-client';

export const MAX_FIELD_BYTES = 256;

export type VerifierMethod = 'Sep58Rebuild' | 'Sep55Attestation' | 'OutOfBand';
export type VerifierVerdict = 'Verified' | 'Mismatch' | 'Unreproducible' | 'Error';

/** Every worker failure/mismatch condition mapped to its Q-07 reason slug. */
export const WORKER_CONDITION_SLUGS = {
  wasmNotFound: 'wasm_not_found',
  noSep58Meta: 'sep58_metadata_missing',
  incompleteSep58Meta: 'sep58_metadata_incomplete',
  imageNotAllowed: 'build_image_not_allowed',
  buildArgsNotAllowed: 'build_arguments_not_allowed',
  sourceUnavailable: 'source_unavailable',
  sourceHashDiffers: 'sep58_source_hash_mismatch',
  archiveUnsafeOrUnsupported: 'archive_unsafe_or_unsupported',
  buildFailed: 'build_failed',
  buildTimedOut: 'build_timed_out',
  rebuiltHashDiffers: 'rebuild_hash_mismatch',
  noSep55Attestation: 'sep55_attestation_not_found',
  attestationRepoDiffers: 'sep55_repo_mismatch',
  attestationSignatureInvalid: 'sep55_attestation_invalid',
  submittedSourceHashDiffers: 'oob_source_hash_mismatch',
  submittedRebuildDiffers: 'oob_rebuild_hash_mismatch',
  verifierInternalError: 'internal_error',
} as const;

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

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const HEX_40_RE = /^[0-9a-fA-F]{40}$/;

function byteLen(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

function formatSep55SourceUri(evidence: TierEvidence): string {
  const base = evidence.sourceUri ?? '';
  if (!base) return '';
  if (evidence.commit && HEX_40_RE.test(evidence.commit) && !base.includes('@')) {
    return `${base}@${evidence.commit.toLowerCase()}`;
  }
  return base;
}

export function toAttestation(outcome: TierOutcome): AttestationPayload {
  let reason = 0;
  if (outcome.verdict !== 'Verified') {
    if (!outcome.slug) {
      throw new Error(`Non-Verified outcome (${outcome.verdict}) must carry a reason slug`);
    }
    const entry = reasonBySlug(outcome.slug);
    if (!entry) {
      throw new Error(`Unknown reason slug: ${outcome.slug}`);
    }
    reason = entry.code;
  }

  let source_uri = '';
  let source_sha256: string | null = null;
  let build_image = '';

  if (outcome.method === 'Sep58Rebuild') {
    source_uri = outcome.evidence.sourceUri ?? '';
    source_sha256 = outcome.evidence.sourceSha256 ?? null;
    build_image = outcome.evidence.buildImage ?? '';
  } else if (outcome.method === 'Sep55Attestation') {
    source_uri = formatSep55SourceUri(outcome.evidence);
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

/**
 * Converts a `TierOutcome` + 64-hex `wasmHash` into the generated
 * `@signet/attestation-registry-client` `Attestation` struct ready for `attest`.
 */
export function toContractAttestation(wasmHash: string, outcome: TierOutcome): Attestation {
  if (!HEX_64_RE.test(wasmHash)) {
    throw new RangeError(`Invalid wasmHash (expected 64 hex chars): ${wasmHash}`);
  }
  const payload = toAttestation(outcome);
  if (payload.source_sha256 !== null && !HEX_64_RE.test(payload.source_sha256)) {
    throw new RangeError(`Invalid source_sha256 (expected 64 hex chars): ${payload.source_sha256}`);
  }
  return {
    wasm_hash: Buffer.from(wasmHash.toLowerCase(), 'hex'),
    method: { tag: payload.method, values: undefined as void },
    result: { tag: payload.verdict, values: undefined as void },
    source_uri: payload.source_uri,
    source_sha256: payload.source_sha256
      ? Buffer.from(payload.source_sha256.toLowerCase(), 'hex')
      : undefined,
    build_image: payload.build_image,
    reason: payload.reason,
    bundle_hash: undefined,
  };
}
