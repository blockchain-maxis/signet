/**
 * Aggregator for `GET /api/v1/verify/{wasmHash}` (#1161).
 */

import { reasonByCode } from '@signet/types';
import {
  DEFAULT_ATTESTATION_SOURCES,
  type AttestationSource,
  type SourceRecord,
} from './source.ts';
import { indexedEventsFromEnv } from './db-source.ts';
import { createOnChainSource, onChainConfigFromEnv } from './onchain-source.ts';

export const CLOSED_UNVERIFIED_REASONS = new Set([
  'no_attestations',
  'only_unsigned_reports',
  'registry_not_configured',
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
  const ghMatch = /^github:([^/\s]+)\/([^/\s#@]+)(?:@([0-9a-f]{40}))?$/.exec(sourceUri);
  if (ghMatch) {
    return {
      sourceRepo: `https://github.com/${ghMatch[1]}/${ghMatch[2]}`,
      sourceRev: ghMatch[3] ?? null,
    };
  }
  const codeloadMatch =
    /^https:\/\/codeload\.github\.com\/([^/\s]+)\/([^/\s]+)\/tar\.gz\/([^/\s?#]+)$/.exec(sourceUri);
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

export function mapReason(code: number): { code: number; slug: string; text: string } | null {
  if (!code) return null;
  const found = reasonByCode(code);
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

async function listVerifiers(
  source: AttestationSource,
  timeoutMs: number,
): Promise<{ address: string; handle: string }[]> {
  if (!source.verifiers) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never[]>((resolve) => {
    timer = setTimeout(() => resolve([]), timeoutMs);
  });
  return Promise.race([source.verifiers().catch(() => []), late]).finally(() =>
    clearTimeout(timer),
  );
}

let configured: readonly AttestationSource[] | null = null;

/** The sources this deployment has, built once so their caches are shared. */
function defaultSources(): readonly AttestationSource[] {
  if (!configured) {
    const onChain = onChainConfigFromEnv();
    configured = onChain
      ? [
          ...DEFAULT_ATTESTATION_SOURCES,
          createOnChainSource(onChain, { indexedEvents: indexedEventsFromEnv(onChain.contractId) }),
        ]
      : DEFAULT_ATTESTATION_SOURCES;
  }
  return configured;
}

export async function getVerification(
  wasmHash: string,
  deps: {
    sources?: readonly AttestationSource[];
    timeoutMs?: number;
  } = {},
): Promise<VerifyResult> {
  const normalizedHash = wasmHash.toLowerCase();
  const sources = deps.sources ?? defaultSources();
  const timeoutMs = deps.timeoutMs ?? 4_000;

  // A source that knows its verifiers lists them; otherwise it is one entry.
  const queriedVerifiers: VerificationResponse['queriedVerifiers'] = (
    await Promise.all(
      sources.map(async (s) => {
        const listed = await listVerifiers(s, timeoutMs);
        return listed.length
          ? listed.map((v) => ({ id: v.address, name: v.handle, kind: s.kind, handle: v.handle }))
          : [{ id: s.id, name: s.name, kind: s.kind, handle: null }];
      }),
    )
  ).flat();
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
          controller.signal.aborted || (err instanceof Error && err.name === 'AbortError');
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
