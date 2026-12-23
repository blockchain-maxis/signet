/**
 * Attestation registry and verification worker health checks (#1221).
 *
 * DRAFT NOTE: Depends on #1175 (attestation registry reader) and #1219
 * (`verification` indexer worker heartbeat). Once merged, wire these helpers
 * into `apps/web/lib/health.ts`, `openapi.ts`, and regenerate SDK types.
 */

export type CheckStatus = 'up' | 'down' | 'skipped';

export interface AttestationRegistryHealthOptions {
  contractId?: string;
  probe?: (contractId: string, signal: AbortSignal) => Promise<number>;
  timeoutMs?: number;
}

export async function checkAttestationRegistry(
  options: AttestationRegistryHealthOptions = {},
): Promise<CheckStatus> {
  const contractId = options.contractId ?? process.env.ATTESTATION_REGISTRY_ID;
  if (!contractId || !contractId.trim()) return 'skipped';

  const probe = options.probe;
  if (!probe) return 'down';

  const timeoutMs = options.timeoutMs ?? 4_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await probe(contractId.trim(), controller.signal);
    return 'up';
  } catch {
    return 'down';
  } finally {
    clearTimeout(timer);
  }
}

export function isVerificationHeartbeatStale(
  rows: ReadonlyArray<{ worker: string; lastSuccessAt: Date | null }>,
  staleAfterMs: number,
  nowMs: number = Date.now(),
): boolean {
  const row = rows.find((r) => r.worker === 'verification');
  if (!row || !row.lastSuccessAt) return true;
  return nowMs - row.lastSuccessAt.getTime() > staleAfterMs;
}
