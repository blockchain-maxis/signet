/**
 * Aggregator for `GET /api/v1/verify/{wasmHash}` (#1161).
 *
 * DRAFT NOTE: Reason lookup uses a local mirror of #1129's `ATTESTATION_REASONS`
 * slugs until PR #1290 merges into `@signet/types`.
 */

import {
  DEFAULT_ATTESTATION_SOURCES,
  type AttestationSource,
  type SourceRecord,
} from './source.ts';

export const CLOSED_UNVERIFIED_REASONS = new Set([
  'no_attestations',
  'only_unsigned_reports',
  'registry_not_configured',
]);

// Subset mirroring packages/contracts/attestation-registry/reasons.json (#1129 / PR #1290).
const FALLBACK_REASON_MAP = new Map<number, { slug: string; text: string }>([
  [101, { slug: 'source_unavailable', text: 'The contract source code could not be downloaded or read.' }],
  [102, { slug: 'build_timed_out', text: "The verification run exceeded the verifier's time limit." }],
  [103, { slug: 'internal_error', text: 'The verifier hit an internal error while checking this contract.' }],
  [201, { slug: 'sep58_metadata_missing', text: 'The contract bytecode has no SEP-58 build metadata in contractmetav0.' }],
  [202, { slug: 'sep58_metadata_incomplete', text: 'The SEP-58 build metadata is missing required fields.' }],
  [203, { slug: 'build_image_not_allowed', text: "The SEP-58 build image is not on the verifier's pinned image allowlist." }],
  [204, { slug: 'build_arguments_not_allowed', text: 'The SEP-58 build arguments or options are not permitted by the verifier.' }],
  [205, { slug: 'rebuild_hash_mismatch', text: 'Rebuilding the claimed source with the SEP-58 metadata produced a different WASM hash.' }],
  [206, { slug: 'build_failed', text: 'The SEP-58 container build failed before producing a WASM binary.' }],
  [301, { slug: 'sep55_attestation_not_found', text: 'No SEP-55 build provenance attestation was found for this WASM hash.' }],
  [302, { slug: 'sep55_repo_mismatch', text: 'The SEP-55 attestation was signed for a different repository than the claimed source.' }],
  [303, { slug: 'sep55_attestation_invalid', text: 'The SEP-55 build provenance attestation failed verification.' }],
  [401, { slug: 'oob_source_hash_mismatch', text: 'The submitted source archive did not hash to the declared source SHA-256.' }],
  [402, { slug: 'oob_rebuild_hash_mismatch', text: 'Rebuilding the submitted source archive produced a different WASM hash.' }],
  [501, { slug: 'upgrade_call_failed', text: 'At least one replayed historical call failed against the new contract build.' }],
  [502, { slug: 'upgrade_interface_changed', text: 'The new contract build removed or incompatibly changed an existing function interface.' }],
]);

export interface VerificationAttestationItem {
  verifier: SourceRecord['verifier'];
  status: 'verified' | 'mismatched' | 'unverified';
  sourceRepo: string | null;
  sourceRev: string | null;
  buildImage: string | null;
  processedAt: string;
  rebuiltHash: string | null;
  signed: boolean;
  method: SourceRecord['method'];
  result: SourceRecord['result'];
  reason: { code: number; slug: string; text: string } | null;
  sourceUri: string;
  sourceSha256: string | null;
  bundleHash: string | null;
  ledger: number | null;
  tx: string | null;
}

export interface VerificationResponse {
  wasmHash: string;
  schemaVersion: '1.0';
  updatedAt: string | null;
  registry: { contractId: string; network: string } | null;
  status: 'verified' | 'mismatched' | 'unverified';
  attestations: VerificationAttestationItem[];
  upgradeChecks: VerificationAttestationItem[];
  queriedVerifiers: Array<{
    id: string;
    name: string;
    kind: 'onchain' | 'reported';
    handle: string | null;
  }>;
  failedVerifiers: Array<{
    id: string;
    name: string;
    reason: 'timeout' | 'unavailable' | 'invalid_response';
  }>;
  unverifiedReasons: string[];
}

export type VerifyResult =
  | { ok: true; data: VerificationResponse }
  | { ok: false; status: 503; reason: 'onchain_unavailable'; data: VerificationResponse };

export function deriveSourceRepoAndRev(sourceUri: string): {
  sourceRepo: string | null;
  sourceRev: string | null;
} {
  const ghMatch = /^github:([^/\s]+)\/([^/\s#]+)$/.exec(sourceUri);
  if (ghMatch) {
    return {
      sourceRepo: `https://github.com/${ghMatch[1]}/${ghMatch[2]}`,
      sourceRev: null,
    };
  }
  const codeloadMatch =
    /^https:\/\/codeload\.github\.com\/([^/\s]+)\/([^/\s]+)\/tar\.gz\/([^/\s?#]+)$/.exec(
      sourceUri,
    );
  if (codeloadMatch) {
    return {
      sourceRepo: `https://github.com/${codeloadMatch[1]}/${codeloadMatch[2]}`,
      sourceRev: codeloadMatch[3]!,
    };
  }
  return { sourceRepo: null, sourceRev: null };
}

function mapVerdictStatus(
  result: SourceRecord['result'],
): 'verified' | 'mismatched' | 'unverified' {
  if (result === 'Verified') return 'verified';
  if (result === 'Mismatch') return 'mismatched';
  return 'unverified';
}

function mapReason(code: number): { code: number; slug: string; text: string } | null {
  if (!code) return null;
  const found = FALLBACK_REASON_MAP.get(code);
  if (found) return { code, slug: found.slug, text: found.text };
  return { code, slug: 'internal_error', text: `Unmapped reason code ${code}.` };
}

function toItem(r: SourceRecord): VerificationAttestationItem {
  const { sourceRepo, sourceRev } = deriveSourceRepoAndRev(r.sourceUri);
  const status = mapVerdictStatus(r.result);
  return {
    verifier: r.verifier,
    status,
    sourceRepo,
    sourceRev,
    buildImage: r.buildImage,
    processedAt: r.processedAt,
    rebuiltHash: status === 'mismatched' ? r.rebuiltHash : null,
    signed: r.signed,
    method: r.method,
    result: r.result,
    reason: mapReason(r.reasonCode),
    sourceUri: r.sourceUri,
    sourceSha256: r.sourceSha256,
    bundleHash: r.bundleHash,
    ledger: r.ledger,
    tx: r.tx,
  };
}

export async function getVerification(
  wasmHash: string,
  deps: {
    sources?: readonly AttestationSource[];
    timeoutMs?: number;
  } = {},
): Promise<VerifyResult> {
  const normalizedHash = wasmHash.toLowerCase();
  const sources = deps.sources ?? DEFAULT_ATTESTATION_SOURCES;
  const timeoutMs = deps.timeoutMs ?? 4_000;

  const queriedVerifiers = sources.map((s) => ({
    id: s.id,
    name: s.name,
    kind: s.kind,
    handle: null as string | null,
  }));
  const failedVerifiers: VerificationResponse['failedVerifiers'] = [];
  const attestations: VerificationAttestationItem[] = [];
  const upgradeChecks: VerificationAttestationItem[] = [];

  const onChainSources = sources.filter((s) => s.kind === 'onchain');
  const registry = onChainSources.find((s) => s.registry)?.registry ?? null;
  let onChainFailed = false;

  const answers = await Promise.all(
    sources.map(async (source) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const records = await source.forWasm(normalizedHash, controller.signal);
        return Array.isArray(records)
          ? { source, items: records.map(toItem) }
          : { source, failed: 'invalid_response' as const };
      } catch (err) {
        const isTimeout =
          controller.signal.aborted ||
          (err instanceof Error && err.name === 'AbortError');
        return { source, failed: isTimeout ? ('timeout' as const) : ('unavailable' as const) };
      } finally {
        clearTimeout(timer);
      }
    }),
  );

  // Folded in source order, so the answer does not depend on who replied first.
  for (const { source, items, failed } of answers) {
    if (failed) {
      failedVerifiers.push({ id: source.id, name: source.name, reason: failed });
      if (source.kind === 'onchain') onChainFailed = true;
      continue;
    }
    for (const item of items) {
      if (item.method === 'UpgradeCheck') {
        upgradeChecks.push(item);
      } else {
        attestations.push(item);
      }
    }
  }

  const signedRecords = attestations.filter((a) => a.signed);
  const unsignedRecords = attestations.filter((a) => !a.signed);

  let status: VerificationResponse['status'] = 'unverified';
  if (signedRecords.some((a) => a.status === 'mismatched')) {
    status = 'mismatched';
  } else if (signedRecords.some((a) => a.status === 'verified')) {
    status = 'verified';
  }

  const reasons = new Set<string>();
  if (onChainSources.length === 0) {
    reasons.add('registry_not_configured');
  } else if (signedRecords.length === 0 && unsignedRecords.length > 0) {
    reasons.add('only_unsigned_reports');
  } else if (signedRecords.length === 0) {
    reasons.add('no_attestations');
  }
  for (const r of [...signedRecords, ...upgradeChecks.filter((check) => check.signed)]) {
    if (r.reason?.slug) reasons.add(r.reason.slug);
  }

  const timestamps = [...attestations, ...upgradeChecks]
    .map((a) => a.processedAt)
    .filter(Boolean)
    .sort();
  const updatedAt = timestamps.length > 0 ? timestamps[timestamps.length - 1]! : null;

  const data: VerificationResponse = {
    wasmHash: normalizedHash,
    schemaVersion: '1.0',
    updatedAt,
    registry,
    status,
    attestations,
    upgradeChecks,
    queriedVerifiers,
    failedVerifiers,
    unverifiedReasons: [...reasons],
  };

  if (onChainFailed) {
    return { ok: false, status: 503, reason: 'onchain_unavailable', data };
  }
  return { ok: true, data };
}
