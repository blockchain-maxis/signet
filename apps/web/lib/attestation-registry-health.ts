/**
 * Attestation registry and verification worker health helpers (#1221).
 *
 * Re-exports `checkAttestationRegistry` from `./health.ts` and provides the
 * standalone `isVerificationHeartbeatStale` predicate for unit testing.
 */

export {
  checkAttestationRegistry,
  type AttestationRegistryHealthOptions,
  type CheckStatus,
} from './health.ts';

export function isVerificationHeartbeatStale(
  rows: ReadonlyArray<{ worker: string; lastSuccessAt: Date | null }>,
  staleAfterMs: number,
  nowMs: number = Date.now(),
): boolean {
  const row = rows.find((r) => r.worker === 'verification');
  if (!row || !row.lastSuccessAt) return true;
  return nowMs - row.lastSuccessAt.getTime() > staleAfterMs;
}
