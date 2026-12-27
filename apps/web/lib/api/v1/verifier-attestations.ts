/**
 * `GET /api/v1/verifiers/{handle}/attestations` (#1222): a verifier's record.
 *
 * The rows are the ones the indexer stores from the registry's events (#1219),
 * so they include verdicts the verifier replaced or revoked, and those of a
 * suspended verifier, which the contract's own `get` leaves out. The
 * registration is read live, because a suspension must show at once.
 *
 * Without a database, a registry or an answer from the chain this is a 503,
 * never an empty list that reads as "has signed nothing".
 */

import { Client } from '@signet/attestation-registry-client';
import {
  attestationMethodFromDb,
  attestationVerdictFromDb,
  networkPassphrase,
  type AttestationMethod,
  type AttestationVerdict,
} from '@signet/types';

import { logger } from '../../logger.ts';
import { resolveHandleDetailed, type HandleResolution } from '../../server/registry-read.ts';
import {
  onChainConfigFromEnv,
  type OnChainSourceConfig,
} from '../../verification/onchain-source.ts';
import { mapReason } from '../../verification/verify.ts';
import {
  encodeCursor,
  parseOperationsCursor,
  V1Error,
  type V1OperationsKeysetCursor,
} from './http.ts';

const REGISTRATION_TTL_MS = 5 * 60_000;
const MAX_REGISTRATIONS = 500;

export interface V1Verifier {
  address: string;
  handle: string;
  registeredLedger: number;
  suspended: boolean;
}

export interface V1VerifierAttestation {
  wasmHash: string;
  method: AttestationMethod;
  result: AttestationVerdict;
  reason: { code: number; slug: string; text: string } | null;
  sourceUri: string;
  sourceSha256: string | null;
  buildImage: string | null;
  ledger: number;
  tx: string | null;
  createdAt: string;
  supersededAt: string | null;
  revokedAt: string | null;
  revokeTx: string | null;
}

export interface AttestationHistoryRow {
  id: string;
  wasmHash: string;
  method: string;
  result: string;
  reason: number;
  sourceUri: string;
  sourceSha256: string | null;
  buildImage: string;
  ledger: number;
  txHash: string | null;
  createdAt: Date;
  supersededAt: Date | null;
  revokedAt: Date | null;
  revokeTxHash: string | null;
}

/** The database reads this needs. Tests pass a fake. */
export interface VerifierHistoryDb {
  /** Addresses the indexer has seen registered under this handle, latest first. */
  verifierAddresses(registryContractId: string, handle: string): Promise<string[]>;
  /** Rows older than the cursor, newest first by `(createdAt, id)`. */
  attestations(args: {
    registryContractId: string;
    verifier: string;
    before: { createdAt: Date; id: string } | null;
    take: number;
  }): Promise<AttestationHistoryRow[]>;
}

export interface VerifierAttestationsDeps {
  /** Undefined when there is no database. */
  db?: VerifierHistoryDb;
  registry?: OnChainSourceConfig | null;
  /** The registry's own record of a verifier, or null when it has none. */
  getVerifier?: (address: string) => Promise<V1Verifier | null>;
  resolveHandle?: (handle: string) => Promise<HandleResolution>;
}

/** A version-2 `{ createdAt, id }` cursor, as the operations list uses. */
export function parseAttestationsCursor(raw: unknown): V1OperationsKeysetCursor | null {
  const cursor = parseOperationsCursor(raw);
  if (!cursor) return null;
  if (cursor.type !== 'keyset') {
    throw new V1Error('bad_request', 'Unsupported cursor version.', { parameter: 'cursor' });
  }
  return { createdAt: cursor.createdAt, id: cursor.id };
}

const prismaDb: VerifierHistoryDb = {
  async verifierAddresses(registryContractId, handle) {
    const { prisma } = await import('@signet/db');
    const rows = await prisma.verifier.findMany({
      where: { registryContractId, handle },
      orderBy: { updatedAt: 'desc' },
      select: { address: true },
    });
    return rows.map((row) => row.address);
  },
  async attestations({ registryContractId, verifier, before, take }) {
    const { prisma } = await import('@signet/db');
    return prisma.verificationAttestation.findMany({
      where: {
        registryContractId,
        verifier,
        ...(before && {
          OR: [
            { createdAt: { lt: before.createdAt } },
            { createdAt: before.createdAt, id: { lt: before.id } },
          ],
        }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take,
    });
  },
};

async function readVerifier(
  config: OnChainSourceConfig,
  address: string,
): Promise<V1Verifier | null> {
  const client = new Client({
    contractId: config.contractId,
    networkPassphrase: networkPassphrase(config.network),
    rpcUrl: config.rpcUrl,
    allowHttp: config.rpcUrl.startsWith('http://'),
  });
  const { result } = await client.get_verifier({ verifier: address });
  return result
    ? {
        address: result.verifier,
        handle: result.handle,
        registeredLedger: result.registered_ledger,
        suspended: result.suspended,
      }
    : null;
}

const registrations = new Map<string, { until: number; value: V1Verifier }>();

/** `readVerifier`, remembered for five minutes. A miss or a failure never is. */
async function cachedVerifier(
  config: OnChainSourceConfig,
  address: string,
): Promise<V1Verifier | null> {
  const key = `${config.contractId}:${address}`;
  const hit = registrations.get(key);
  if (hit && Date.now() < hit.until) return hit.value;
  const value = await readVerifier(config, address);
  registrations.delete(key);
  if (value) registrations.set(key, { until: Date.now() + REGISTRATION_TTL_MS, value });
  while (registrations.size > MAX_REGISTRATIONS) {
    registrations.delete(registrations.keys().next().value as string);
  }
  return value;
}

const unavailable = (message: string) => new V1Error('unavailable', message);

/** Runs a read whose failure means "cannot tell", which is a 503. */
async function reachable<T>(what: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    logger.warn({ err, what }, 'api.v1.verifierAttestations.unavailable');
    throw unavailable(`${what} could not be read. Try again later.`);
  }
}

function toV1(row: AttestationHistoryRow): V1VerifierAttestation[] {
  const method = attestationMethodFromDb(row.method);
  const result = attestationVerdictFromDb(row.result);
  // The database's CHECK constraints rule this out.
  if (!method || !result) return [];
  return [
    {
      wasmHash: row.wasmHash,
      method,
      result,
      reason: mapReason(row.reason),
      sourceUri: row.sourceUri,
      sourceSha256: row.sourceSha256,
      buildImage: row.buildImage || null,
      ledger: row.ledger,
      tx: row.txHash,
      createdAt: row.createdAt.toISOString(),
      supersededAt: row.supersededAt?.toISOString() ?? null,
      revokedAt: row.revokedAt?.toISOString() ?? null,
      revokeTx: row.revokeTxHash,
    },
  ];
}

export async function getV1VerifierAttestations(
  handle: string,
  options: { cursor?: V1OperationsKeysetCursor | null; limit?: number } = {},
  deps: VerifierAttestationsDeps = {},
): Promise<{
  data: V1VerifierAttestation[];
  meta: { nextCursor: string | null; verifier: V1Verifier };
}> {
  const limit = options.limit ?? 25;
  const db = 'db' in deps ? deps.db : process.env.DATABASE_URL ? prismaDb : undefined;
  if (!db) throw unavailable('This deployment has no database, which this history is read from.');
  const registry = deps.registry === undefined ? onChainConfigFromEnv() : deps.registry;
  if (!registry) throw unavailable('This deployment has no attestation registry configured.');

  const getVerifier = deps.getVerifier ?? ((address) => cachedVerifier(registry, address));
  const resolveHandle = deps.resolveHandle ?? ((h) => resolveHandleDetailed(h));

  // The indexer's rows also find a verifier whose handle was released since. A
  // registration it has not caught up on is found through the handle's wallet.
  const addresses = new Set(
    await reachable('The database', () => db.verifierAddresses(registry.contractId, handle)),
  );
  if (addresses.size === 0) {
    const resolution = await resolveHandle(handle);
    if (resolution.status === 'bound') addresses.add(resolution.wallet);
    else if (resolution.status !== 'unbound') {
      throw unavailable('The identity registry could not be asked. Try again later.');
    }
  }

  let verifier: V1Verifier | undefined;
  for (const address of addresses) {
    const info = await reachable('The attestation registry', () => getVerifier(address));
    if (info?.handle === handle) {
      verifier = info;
      break;
    }
  }
  if (!verifier) {
    throw new V1Error('not_found', `'${handle}' is not a registered verifier.`, {
      reason: 'not_a_verifier',
    });
  }

  const { address } = verifier;
  const { cursor } = options;
  const rows = await reachable('The database', () =>
    db.attestations({
      registryContractId: registry.contractId,
      verifier: address,
      before: cursor ? { createdAt: new Date(cursor.createdAt), id: cursor.id } : null,
      take: limit + 1,
    }),
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor =
    rows.length > limit && last
      ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last.id }, 2)
      : null;
  return { data: page.flatMap(toV1), meta: { nextCursor, verifier } };
}
