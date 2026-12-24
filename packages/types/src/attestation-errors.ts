/**
 * One message per error code of the attestation registry contract.
 *
 * Mirrored from the `Error` enum in
 * `packages/contracts/attestation-registry/src/lib.rs`, whose number a failed
 * call reports as `Error(Contract, #N)`. `scripts/check-contract-errors.mjs`
 * guards the codes, and the "Errors" table in the contract's README, in CI.
 *
 * The messages are written for whoever operates a verifier. A code that is not
 * listed is `undefined`: a newer contract may return one, so callers need a
 * fallback.
 */
export const ATTESTATION_ERROR_MESSAGES: Readonly<Record<number, string | undefined>> = {
  // AlreadyInitialized
  1: 'The attestation registry is already initialized.',
  // NotInitialized
  2: 'The attestation registry has not been initialized yet.',
  // VerifierNotRegistered
  3: 'This verifier is not registered on the attestation registry.',
  // HandleNotBound
  4: "This handle is not bound to the verifier's wallet on the identity registry.",
  // IdentityRegistryUnavailable
  5: "The identity registry could not be called to check the verifier's handle.",
  // VerdictNotAllowed
  6: 'This verdict does not fit the method: UpgradeCheck takes only Passed or Failed, and no other method takes those two.',
  // BundleHashRequired
  7: 'An UpgradeCheck attestation must include a bundle hash.',
  // InvalidReason
  8: 'The reason code must be 0 for Verified and Passed, and non-zero for every other verdict.',
  // FieldTooLong
  9: 'A field is too long: a handle can have at most 32 bytes, and a source URI or build image at most 256.',
  // TooManyVerifiers
  10: 'This wasm hash already has attestations from 16 verifiers, the most it can hold.',
  // PageTooLarge
  11: 'The page is too large: ask for at most 10 entries at a time.',
  // AttestationNotFound
  12: 'This verifier has no attestation to revoke for this wasm hash and method.',
  // VerifierSuspended
  13: 'This verifier is suspended, so it cannot register or attest until the admin lifts the suspension.',
  // AlreadySuspended
  14: 'This verifier is already suspended.',
  // NotSuspended
  15: 'This verifier is not suspended.',
  // TooManySuspended
  16: 'No more verifiers can be suspended, because 64 already are.',
};
