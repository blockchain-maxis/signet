/**
 * Pure data helpers for the `/docs/api#verification` section (#1185).
 *
 * Every reason slug and evidence flag table row is derived directly from
 * `@signet/types` (`ATTESTATION_REASONS`), `#1161` (`CLOSED_UNVERIFIED_REASONS`),
 * and `#1172` (`FLAG_TEXT`), so the published API docs cannot drift from code.
 */

import { ATTESTATION_REASONS } from '@signet/types';
import { FLAG_TEXT } from '../api/v1/evidence.ts';
import { CLOSED_UNVERIFIED_REASONS } from '../verification/verify.ts';
import { PAGE_REASON_COPY } from '../verify/reasons.ts';
import type { ReferenceOperation } from './api-reference.ts';

export interface VerificationMethodDoc {
  method: 'Sep58Rebuild' | 'Sep55Attestation' | 'OutOfBand';
  label: string;
  proves: string;
  doesNotProve: string;
}

export const VERIFICATION_METHODS_DOC: readonly VerificationMethodDoc[] = [
  {
    method: 'Sep58Rebuild',
    label: 'SEP-58 independent rebuild',
    proves:
      'A registered verifier fetched the source named in the deployed WASM metadata, rebuilt it inside a sandboxed container from the pinned build image, and matched the deployed bytecode hash byte-for-byte.',
    doesNotProve:
      'Does not prove the contract is safe, audited, bug-free, or endorsed by Signet.',
  },
  {
    method: 'Sep55Attestation',
    label: 'SEP-55 GitHub build attestation',
    proves:
      'A registered verifier verified a cryptographic Sigstore build attestation showing a GitHub Actions workflow in the named repository produced these exact bytecode bytes.',
    doesNotProve:
      'Does not prove the bytecode was independently rebuilt outside GitHub Actions, nor that the code is safe.',
  },
  {
    method: 'OutOfBand',
    label: 'Out-of-band source submission',
    proves:
      'Someone submitted a source archive or commit separately from the deployed WASM, and a registered verifier rebuilt it to match the live bytecode hash.',
    doesNotProve:
      'Weaker than a SEP-58 rebuild because the deployer did not commit the build plan into the deployed WASM itself, and still says nothing about code safety.',
  },
];

export interface VerificationReasonRow {
  slug: string;
  code: number | null;
  text: string;
}

export interface EvidenceFlagRow {
  flag: string;
  text: string;
}

/**
 * Every `unverifiedReasons` slug served by `GET /api/v1/verify/{wasmHash}`:
 * #1161's closed page-level set followed by every on-chain code from #1129.
 */
export function getVerificationReasonRows(): VerificationReasonRow[] {
  const rows: VerificationReasonRow[] = [];
  for (const slug of CLOSED_UNVERIFIED_REASONS) {
    rows.push({
      slug,
      code: null,
      text: PAGE_REASON_COPY[slug]?.text ?? slug,
    });
  }
  for (const reason of ATTESTATION_REASONS) {
    rows.push({
      slug: reason.slug,
      code: reason.code,
      text: reason.text,
    });
  }
  return rows;
}

/** Every evidence flag and its plain sentence from #1172's `FLAG_TEXT`. */
export function getEvidenceFlagRows(): EvidenceFlagRow[] {
  return Object.entries(FLAG_TEXT).map(([flag, text]) => ({ flag, text }));
}

const VERIFICATION_OPERATION_IDS = new Set([
  'getContractProvenance',
  'getVerification',
  'getEvidence',
  'getVerifierAttestations',
]);

/** Whether an operation page should link back to `/docs/api#verification`. */
export function isVerificationOperation(
  op: Pick<ReferenceOperation, 'operationId' | 'tags'>,
): boolean {
  return (
    VERIFICATION_OPERATION_IDS.has(op.operationId) ||
    Boolean(op.tags?.includes('Verification'))
  );
}
