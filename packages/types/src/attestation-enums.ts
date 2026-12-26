/**
 * How the attestation registry's `Method` and `Verdict` variants are stored in
 * the database: as snake_case text (#1219). The indexer writes these strings
 * and the web app reads them, so the mapping lives here.
 */

import {
  ATTESTATION_METHODS,
  ATTESTATION_VERDICTS,
  type AttestationMethod,
  type AttestationVerdict,
} from './attestation-reasons.ts';

/** `Sep58Rebuild` → `sep58_rebuild`. */
export function attestationVariantToDb(variant: AttestationMethod | AttestationVerdict): string {
  return variant.replace(/(?!^)([A-Z])/g, '_$1').toLowerCase();
}

const METHOD_BY_TEXT = /*#__PURE__*/ new Map<string, AttestationMethod>(
  ATTESTATION_METHODS.map((m) => [attestationVariantToDb(m), m]),
);

const VERDICT_BY_TEXT = /*#__PURE__*/ new Map<string, AttestationVerdict>(
  ATTESTATION_VERDICTS.map((v) => [attestationVariantToDb(v), v]),
);

/** The `Method` a stored string names, or undefined. */
export function attestationMethodFromDb(text: string): AttestationMethod | undefined {
  return METHOD_BY_TEXT.get(text);
}

/** The `Verdict` a stored string names, or undefined. */
export function attestationVerdictFromDb(text: string): AttestationVerdict | undefined {
  return VERDICT_BY_TEXT.get(text);
}
