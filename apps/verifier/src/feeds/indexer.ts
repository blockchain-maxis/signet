/**
 * Indexer feed for the hosted verifier (#1159).
 *
 * Reads distinct non-null `Contract.wasmHash` values where `executableType = 'wasm'`
 * and enqueues a job for each hash that has no job yet.
 */

import type { EnqueueJobInput } from '../queue/postgres.ts';

export interface IndexerFeedStore {
  contract: {
    findMany(args: {
      where: { executableType: 'wasm'; wasmHash: { not: null } };
      select: { wasmHash: true; network: true; address: true };
      distinct: ['wasmHash', 'network'];
    }): Promise<Array<{ wasmHash: string | null; network: string; address: string }>>;
  };
}

export async function runIndexerFeed(deps: {
  db: IndexerFeedStore;
  enqueue: (job: EnqueueJobInput) => Promise<unknown>;
}): Promise<{ enqueued: number }> {
  const contracts = await deps.db.contract.findMany({
    where: { executableType: 'wasm', wasmHash: { not: null } },
    select: { wasmHash: true, network: true, address: true },
    distinct: ['wasmHash', 'network'],
  });

  const seen = new Set<string>();
  let enqueued = 0;
  for (const c of contracts) {
    if (!c.wasmHash) continue;
    const hash = c.wasmHash.toLowerCase();
    const dedupeKey = `indexer:${c.network}:${hash}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    await deps.enqueue({
      dedupeKey,
      wasmHash: hash,
      contractId: c.address,
      network: c.network,
      kind: 'verify',
    });
    enqueued++;
  }
  return { enqueued };
}
