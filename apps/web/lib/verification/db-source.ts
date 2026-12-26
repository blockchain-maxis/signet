/**
 * The signing transactions the indexer stored (#1220), from the
 * `VerificationAttestation` rows its `verification` worker writes (#1219).
 *
 * The chain decides which records exist, so this is not a source of its own:
 * it gives the on-chain source the transaction and time of records whose
 * event the public RPC no longer serves.
 */

import { attestationMethodFromDb } from '@signet/types';

import type { AttestedEvent } from './onchain-source.ts';

/** The columns this reads. */
export interface IndexedAttestation {
  verifier: string;
  method: string;
  ledger: number;
  txHash: string | null;
  createdAt: Date;
}

/** The slice of the Prisma client this uses. Tests pass a fake. */
export interface AttestationTable {
  findMany(args: {
    where: { registryContractId: string; wasmHash: string; supersededAt: null; revokedAt: null };
    orderBy: { ledger: 'asc' };
    select: { verifier: true; method: true; ledger: true; txHash: true; createdAt: true };
  }): Promise<IndexedAttestation[]>;
}

async function prismaTable(): Promise<AttestationTable> {
  const { prisma } = await import('@signet/db');
  return prisma.verificationAttestation as unknown as AttestationTable;
}

/**
 * Reads the current rows of one hash: neither superseded nor revoked, and from
 * this registry, so a redeployed one never mixes in. Rejects when the database
 * cannot be read.
 */
export function createIndexedEvents(
  registryContractId: string,
  table: () => Promise<AttestationTable> = prismaTable,
): (wasmHash: string) => Promise<AttestedEvent[]> {
  return async (wasmHash) => {
    const rows = await (
      await table()
    ).findMany({
      where: { registryContractId, wasmHash, supersededAt: null, revokedAt: null },
      orderBy: { ledger: 'asc' },
      select: { verifier: true, method: true, ledger: true, txHash: true, createdAt: true },
    });
    return rows.flatMap((row) => {
      const method = attestationMethodFromDb(row.method);
      // A row rebuilt from contract state has no transaction to give.
      if (!method || !row.txHash) return [];
      return [
        {
          verifier: row.verifier,
          method,
          ledger: row.ledger,
          txHash: row.txHash,
          closedAt: row.createdAt.toISOString(),
        },
      ];
    });
  };
}

/** The reader for this deployment, or undefined when it has no database. */
export function indexedEventsFromEnv(
  registryContractId: string,
  env: Record<string, string | undefined> = process.env,
): ((wasmHash: string) => Promise<AttestedEvent[]>) | undefined {
  return env.DATABASE_URL ? createIndexedEvents(registryContractId) : undefined;
}
