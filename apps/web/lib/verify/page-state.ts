/**
 * Which state `/verify/{address}` is in (#1167).
 *
 * "We couldn't check" must never look like "not verified", so the choice is
 * made here, once, from what the loaders answered. Pure and client-safe: the
 * not-found boundary uses it too.
 */

const CONTRACT_SHAPE = /^C[A-Z2-7]{55}$/;

export type ContractPresence = 'present' | 'not-found' | 'unavailable';

/**
 * Whether a contract is on the network. A failed live read is `unavailable`
 * even for an indexed contract: the hash the index holds may have been upgraded
 * away, and a verdict on it would be about code that is no longer running.
 */
export function selectPresence(
  failure: 'not-found' | 'unread' | undefined,
  indexed: boolean,
): ContractPresence {
  if (failure === 'unread') return 'unavailable';
  // An evicted instance also reads as not found, but an indexed one did exist.
  if (failure === 'not-found' && !indexed) return 'not-found';
  return 'present';
}

export type VerdictState = 'unavailable' | 'not-checkable' | 'never-checked' | 'verdict';

/** The parts of a `VerifyResult` (#1161) that decide the state. */
export interface VerificationAnswer {
  ok: boolean;
  data: {
    registry: unknown;
    attestations: readonly { signed: boolean }[];
    queriedVerifiers: readonly unknown[];
    failedVerifiers: readonly unknown[];
  };
}

/**
 * `unavailable` is a check that failed and can be retried. `not-checkable` is
 * one there was nothing to run: no wasm to look up, or no registry configured.
 */
export function selectVerdictState(verification: VerificationAnswer | null): VerdictState {
  if (!verification) return 'not-checkable';
  if (!verification.ok) return 'unavailable';
  if (!verification.data.registry) return 'not-checkable';
  return verification.data.attestations.some((a) => a.signed) ? 'verdict' : 'never-checked';
}

/** "3 verifiers were asked.", with the ones that did not answer. */
export function describeAsked(data: VerificationAnswer['data']): string {
  const asked = data.queriedVerifiers.length;
  const silent = data.failedVerifiers.length;
  const verifiers = asked === 1 ? '1 verifier was asked' : `${asked} verifiers were asked`;
  return silent === 0 ? `${verifiers}.` : `${verifiers}, and ${silent} did not answer.`;
}

/** What the 404 says: the page cannot be told which `notFound()` it is for, only the URL. */
export function describeNotFound(address: unknown, network: string): string {
  return typeof address === 'string' && CONTRACT_SHAPE.test(address)
    ? `No contract with this ID exists on ${network}`
    : 'This is not a contract ID or a WASM hash';
}
