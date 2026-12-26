/**
 * Shared attestation reason-code table (off-chain ABI for `Attestation.reason`).
 *
 * Mirrored from `packages/contracts/attestation-registry/reasons.json` and
 * guarded in CI by `scripts/check-attestation-reasons.mjs`.
 *
 * Rules:
 * - Code `0` means no reason (`Verified` / `Passed`).
 * - Append-only: never renumber, reuse, or change the slug of an existing code.
 */

export const ATTESTATION_METHODS = [
  'Sep58Rebuild',
  'Sep55Attestation',
  'OutOfBand',
  'UpgradeCheck',
] as const;

export type AttestationMethod = (typeof ATTESTATION_METHODS)[number];

export const ATTESTATION_VERDICTS = [
  'Verified',
  'Mismatch',
  'Unreproducible',
  'Error',
  'Passed',
  'Failed',
] as const;

export type AttestationVerdict = (typeof ATTESTATION_VERDICTS)[number];

export interface AttestationReason {
  readonly code: number;
  readonly slug: string;
  readonly methods: readonly AttestationMethod[];
  readonly verdicts: readonly AttestationVerdict[];
  readonly text: string;
}

export const ATTESTATION_REASONS: readonly AttestationReason[] = [
  {
    code: 101,
    slug: 'source_unavailable',
    methods: ['Sep58Rebuild', 'Sep55Attestation', 'OutOfBand', 'UpgradeCheck'],
    verdicts: ['Unreproducible', 'Error'],
    text: 'The contract source code could not be downloaded or read.',
  },
  {
    code: 102,
    slug: 'build_timed_out',
    methods: ['Sep58Rebuild', 'Sep55Attestation', 'OutOfBand', 'UpgradeCheck'],
    verdicts: ['Unreproducible', 'Error'],
    text: "The verification run exceeded the verifier's time limit.",
  },
  {
    code: 103,
    slug: 'internal_error',
    methods: ['Sep58Rebuild', 'Sep55Attestation', 'OutOfBand', 'UpgradeCheck'],
    verdicts: ['Error'],
    text: 'The verifier hit an internal error while checking this contract.',
  },
  {
    code: 104,
    slug: 'wasm_not_found',
    methods: ['Sep58Rebuild', 'Sep55Attestation', 'OutOfBand', 'UpgradeCheck'],
    verdicts: ['Unreproducible', 'Error'],
    text: 'The contract bytecode could not be found on the source network.',
  },
  {
    code: 105,
    slug: 'archive_unsafe_or_unsupported',
    methods: ['Sep58Rebuild', 'Sep55Attestation', 'OutOfBand', 'UpgradeCheck'],
    verdicts: ['Unreproducible'],
    text: 'The source archive format is unsupported or failed safety checks.',
  },
  {
    code: 201,
    slug: 'sep58_metadata_missing',
    methods: ['Sep58Rebuild'],
    verdicts: ['Unreproducible'],
    text: 'The contract bytecode has no SEP-58 build metadata in contractmetav0.',
  },
  {
    code: 202,
    slug: 'sep58_metadata_incomplete',
    methods: ['Sep58Rebuild'],
    verdicts: ['Unreproducible'],
    text: 'The SEP-58 build metadata is missing required fields.',
  },
  {
    code: 203,
    slug: 'build_image_not_allowed',
    methods: ['Sep58Rebuild'],
    verdicts: ['Unreproducible'],
    text: "The SEP-58 build image is not on the verifier's pinned image allowlist.",
  },
  {
    code: 204,
    slug: 'build_arguments_not_allowed',
    methods: ['Sep58Rebuild'],
    verdicts: ['Unreproducible'],
    text: 'The SEP-58 build arguments or options are not permitted by the verifier.',
  },
  {
    code: 205,
    slug: 'rebuild_hash_mismatch',
    methods: ['Sep58Rebuild'],
    verdicts: ['Mismatch'],
    text: 'Rebuilding the claimed source with the SEP-58 metadata produced a different WASM hash.',
  },
  {
    code: 206,
    slug: 'build_failed',
    methods: ['Sep58Rebuild'],
    verdicts: ['Unreproducible', 'Error'],
    text: 'The SEP-58 container build failed before producing a WASM binary.',
  },
  {
    code: 207,
    slug: 'sep58_source_hash_mismatch',
    methods: ['Sep58Rebuild'],
    verdicts: ['Mismatch', 'Unreproducible'],
    text: 'The downloaded SEP-58 source archive did not match the declared source_sha256.',
  },
  {
    code: 301,
    slug: 'sep55_attestation_not_found',
    methods: ['Sep55Attestation'],
    verdicts: ['Unreproducible'],
    text: 'No SEP-55 build provenance attestation was found for this WASM hash.',
  },
  {
    code: 302,
    slug: 'sep55_repo_mismatch',
    methods: ['Sep55Attestation'],
    verdicts: ['Mismatch'],
    text: 'The SEP-55 attestation was signed for a different repository than the claimed source.',
  },
  {
    code: 303,
    slug: 'sep55_attestation_invalid',
    methods: ['Sep55Attestation'],
    verdicts: ['Mismatch', 'Unreproducible'],
    text: 'The SEP-55 build provenance attestation failed verification.',
  },
  {
    code: 401,
    slug: 'oob_source_hash_mismatch',
    methods: ['OutOfBand'],
    verdicts: ['Mismatch', 'Unreproducible'],
    text: 'The submitted source archive did not hash to the declared source SHA-256.',
  },
  {
    code: 402,
    slug: 'oob_rebuild_hash_mismatch',
    methods: ['OutOfBand'],
    verdicts: ['Mismatch'],
    text: 'Rebuilding the submitted source archive produced a different WASM hash.',
  },
  {
    code: 501,
    slug: 'upgrade_call_failed',
    methods: ['UpgradeCheck'],
    verdicts: ['Failed'],
    text: 'At least one replayed historical call failed against the new contract build.',
  },
  {
    code: 502,
    slug: 'upgrade_interface_changed',
    methods: ['UpgradeCheck'],
    verdicts: ['Failed'],
    text: 'The new contract build removed or incompatibly changed an existing function interface.',
  },
];

const BY_CODE = /*#__PURE__*/ new Map<number, AttestationReason>(
  ATTESTATION_REASONS.map((r) => [r.code, r]),
);

const BY_SLUG = /*#__PURE__*/ new Map<string, AttestationReason>(
  ATTESTATION_REASONS.map((r) => [r.slug, r]),
);

export function reasonByCode(code: number): AttestationReason | undefined {
  return BY_CODE.get(code);
}

export function reasonBySlug(slug: string): AttestationReason | undefined {
  return BY_SLUG.get(slug);
}
