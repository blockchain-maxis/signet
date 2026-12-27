/**
 * What the verdict page says about a result that is not a match (#1165).
 *
 * The sentence for each on-chain reason code is #1129's `text`, shown as it is.
 * This file adds only what a page needs on top: what the developer can do, and
 * where the fault likely lies. A new code without an entry here fails the test.
 *
 * Pure: no env and no network.
 */

import { reasonByCode, reasonBySlug } from '@signet/types';

/** Where the fault likely lies, so "could not reproduce" does not read as blame. */
export type ReasonFault = 'toolchain' | 'source' | 'neither';

export const FAULT_LABELS: Record<ReasonFault, string> = {
  toolchain: 'Likely a limit of the tools, not of the source',
  source: 'Likely about the source or what was published with it',
  neither: 'Says nothing about the source',
};

interface ReasonCopy {
  action: string;
  fault: ReasonFault;
}

/** Keyed by slug: every entry of `ATTESTATION_REASONS`. */
export const RECORD_REASON_COPY: Record<string, ReasonCopy> = {
  source_unavailable: {
    action: 'The developer can check that the source address is public and still online.',
    fault: 'source',
  },
  build_timed_out: {
    action: 'Ask a verifier with a longer time limit to run the check again.',
    fault: 'toolchain',
  },
  internal_error: {
    action: 'Ask the verifier to run the check again, or ask another verifier.',
    fault: 'toolchain',
  },
  wasm_not_found: {
    action: 'Check the contract address or wasm hash, and the network it is on.',
    fault: 'neither',
  },
  archive_unsafe_or_unsupported: {
    action: 'The developer can publish the source as a plain archive with no links or unsafe paths.',
    fault: 'source',
  },
  sep58_metadata_missing: {
    action: 'The developer can publish build metadata, or submit the source separately.',
    fault: 'source',
  },
  sep58_metadata_incomplete: {
    action: 'The developer can rebuild with all the SEP-58 fields set and deploy that build.',
    fault: 'source',
  },
  build_image_not_allowed: {
    action: 'The developer can build with a pinned image that the verifier accepts.',
    fault: 'toolchain',
  },
  build_arguments_not_allowed: {
    action: 'The developer can build with the standard arguments, without extra options.',
    fault: 'toolchain',
  },
  rebuild_hash_mismatch: {
    action: 'The developer can check that the published commit and metadata are the ones deployed.',
    fault: 'source',
  },
  build_failed: {
    action: 'The developer can reproduce the build in the named image and fix what stops it.',
    fault: 'toolchain',
  },
  sep58_source_hash_mismatch: {
    action: 'The developer can check that the published archive is the one named in the metadata.',
    fault: 'source',
  },
  sep55_attestation_not_found: {
    action: 'The developer can publish a build attestation from their GitHub workflow.',
    fault: 'source',
  },
  sep55_repo_mismatch: {
    action: 'The developer can correct the source address, or attest from the named repository.',
    fault: 'source',
  },
  sep55_attestation_invalid: {
    action: 'The developer can run the release workflow again to issue a new attestation.',
    fault: 'source',
  },
  oob_source_hash_mismatch: {
    action: 'Submit the source again with the SHA-256 of the exact archive.',
    fault: 'source',
  },
  oob_rebuild_hash_mismatch: {
    action: 'The developer can check that the submitted archive is the code that was deployed.',
    fault: 'source',
  },
  upgrade_call_failed: {
    action: 'The developer can replay the failing calls and fix them before upgrading.',
    fault: 'source',
  },
  upgrade_interface_changed: {
    action: 'The developer can restore the old function signatures, or tell callers to update.',
    fault: 'source',
  },
};

/** #1161's closed set, for a page with no signed result. */
export const PAGE_REASON_COPY: Record<string, ReasonCopy & { text: string }> = {
  no_attestations: {
    text: 'No verifier has signed a result for this code.',
    action: 'The developer can ask a verifier to check it.',
    fault: 'neither',
  },
  only_unsigned_reports: {
    text: 'There are reports about this code, but none is signed on-chain.',
    action: 'Ask a registered verifier to check it and sign the result.',
    fault: 'neither',
  },
  registry_not_configured: {
    text: 'This site is not connected to an attestation registry, so it could not look.',
    action: 'Nothing is needed from the developer. Try again later.',
    fault: 'neither',
  },
};

export const VERIFIER_ERROR_SENTENCE = 'The verifier hit an error and reached no verdict.';

export interface ReasonNote {
  /** The plain sentence. */
  text: string;
  action: string | null;
  fault: string | null;
  /** The raw code, for people who file bugs. */
  code: string;
}

/** The note for an attestation's `reason`, or null when it carries none. */
export function recordReason(
  result: string,
  reason: { code: number; slug: string } | null,
): ReasonNote | null {
  if (!reason) return null;
  // The API reports an unmapped code under `internal_error`, so go by the code.
  const known = reasonByCode(reason.code);
  const copy = known ? RECORD_REASON_COPY[known.slug] : undefined;
  const sentence = known?.text ?? `The verifier gave reason code ${reason.code}.`;
  return {
    text: result === 'Error' ? `${VERIFIER_ERROR_SENTENCE} ${sentence}` : sentence,
    action: copy?.action ?? null,
    fault: copy ? FAULT_LABELS[copy.fault] : null,
    code: known ? `${reason.code} ${known.slug}` : String(reason.code),
  };
}

/** The note for one of #1161's page-level `unverifiedReasons`, or null otherwise. */
export function pageReason(slug: string): ReasonNote | null {
  const copy = PAGE_REASON_COPY[slug];
  // Record slugs appear in `unverifiedReasons` too; they are shown per record.
  if (!copy || reasonBySlug(slug)) return null;
  return { text: copy.text, action: copy.action, fault: null, code: slug };
}
