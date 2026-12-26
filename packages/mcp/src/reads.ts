/**
 * The two API reads behind the tools, over `@signet/sdk`.
 *
 * `@signet/sdk` has no `getProvenance` / `getVerification` yet (#1180), so these
 * go through its generic `request`, which has the same retries and typed errors.
 * Once #1180 merges, this file becomes those two calls.
 *
 * Bodies are checked here: one that does not have the expected shape throws, so
 * it is reported as "could not check" and never read as an answer.
 */
import { NotFoundError, type SignetClient } from '@signet/sdk';
import { z } from 'zod';

/** The part of `SignetClient` this package uses. */
export type Signet = Pick<SignetClient, 'request'>;

const attestation = z.object({
  verifier: z.object({
    name: z.string(),
    url: z.string().nullable(),
    handle: z.string().nullable(),
    address: z.string(),
  }),
  status: z.enum(['verified', 'mismatched', 'unverified']),
  signed: z.boolean(),
  method: z.string(),
  result: z.string(),
  reason: z.object({ code: z.number(), slug: z.string(), text: z.string() }).nullable(),
  sourceRepo: z.string().nullable(),
  sourceRev: z.string().nullable(),
  rebuiltHash: z.string().nullable(),
  processedAt: z.string(),
  tx: z.string().nullable(),
});

const upgradeCheck = attestation.extend({ bundleHash: z.string().nullable() });

const verification = z.object({
  wasmHash: z.string(),
  registry: z.object({ contractId: z.string(), network: z.string() }).nullable(),
  status: z.enum(['verified', 'mismatched', 'unverified']),
  attestations: z.array(attestation),
  /** Absent from a deployment older than upgrade checks. */
  upgradeChecks: z.array(upgradeCheck).optional(),
  failedVerifiers: z.array(z.object({ id: z.string(), name: z.string(), reason: z.string() })),
  unverifiedReasons: z.array(z.string()),
});

/** `GET /api/v1/contracts/{address}/provenance`, as #1162 specifies it. */
const provenance = z.object({
  address: z.string(),
  network: z.string(),
  contractType: z.enum(['wasm', 'stellar_asset']),
  wasmHash: z.string().nullable(),
  deployer: z
    .object({
      address: z.string(),
      deployTxHash: z.string().nullable(),
      deployedAt: z.string().nullable(),
      factoryCreated: z.boolean().nullable(),
    })
    .nullable(),
  builder: z.object({ handle: z.string() }).nullable(),
});

export type Attestation = z.infer<typeof attestation>;
export type Verification = z.infer<typeof verification>;
export type Provenance = z.infer<typeof provenance>;

/** Who deployed a contract and the code it runs now; null when no such contract exists. */
export async function readProvenance(
  signet: Signet,
  address: string,
  network: string | undefined,
  signal?: AbortSignal,
): Promise<Provenance | null> {
  let data: unknown;
  try {
    ({ data } = await signet.request(`/contracts/${encodeURIComponent(address)}/provenance`, {
      query: { network },
      signal,
    }));
  } catch (err) {
    // Only the API's own `not_found` is an answer. A deployment without this
    // route sends a 404 page with no code, which says nothing about the contract.
    if (err instanceof NotFoundError && err.code === 'not_found') return null;
    throw err;
  }
  const found = provenance.parse(data);
  if (network && found.network !== network) {
    throw new Error(`asked about ${network}, but the deployment answered for ${found.network}`);
  }
  if (found.contractType === 'wasm' && !found.wasmHash) {
    throw new Error('the deployment did not say which code the contract runs');
  }
  return found;
}

/** The signed and reported results for a wasm hash. An unattested hash is an answer, not an error. */
export async function readVerification(
  signet: Signet,
  wasmHash: string,
  signal?: AbortSignal,
): Promise<Verification> {
  const { data } = await signet.request(`/verify/${encodeURIComponent(wasmHash)}`, { signal });
  return verification.parse(data);
}
