/**
 * Indexer feed for the hosted verifier (#1159).
 *
 * Reads distinct non-null `Contract.wasmHash` values where
 * `executableType = 'wasm'` and enqueues an `auto` verification job for each
 * hash with the contract's `network`.
 */

import type { JobStore } from '../queue/types.js';

export const DEFAULT_INDEXER_FEED_MS = 10 * 60 * 1000;

export interface IndexerFeedStore {
  contract: {
    findMany(args: {
      where: { executableType: 'wasm'; wasmHash: { not: null } };
      select: { wasmHash: true; network: true; address: true };
      distinct: ['wasmHash', 'network'];
    }): Promise<Array<{ wasmHash: string | null; network: string; address: string }>>;
  };
}

export interface RunIndexerFeedDeps {
  db: IndexerFeedStore;
  store: Pick<JobStore, 'enqueue'>;
  now?: () => number;
}

export async function runIndexerFeed({
  db,
  store,
  now = Date.now,
}: RunIndexerFeedDeps): Promise<{ enqueued: number }> {
  const contracts = await db.contract.findMany({
    where: { executableType: 'wasm', wasmHash: { not: null } },
    select: { wasmHash: true, network: true, address: true },
    distinct: ['wasmHash', 'network'],
  });

  const seen = new Set<string>();
  let enqueued = 0;
  const ts = now();

  for (const c of contracts) {
    if (!c.wasmHash) continue;
    if (c.network !== 'testnet' && c.network !== 'mainnet') continue;
    const hash = c.wasmHash.toLowerCase();
    const key = `${c.network}:${hash}`;
    if (seen.has(key)) continue;
    seen.add(key);

    await store.enqueue(
      {
        wasmHash: hash,
        contractId: c.address,
        network: c.network,
        kind: 'auto',
      },
      ts,
    );
    enqueued++;
  }
  return { enqueued };
}

export function startIndexerFeed(
  deps: RunIndexerFeedDeps,
  intervalMs: number = DEFAULT_INDEXER_FEED_MS,
  onError?: (err: unknown) => void,
): { stop: () => void } {
  const tick = () => {
    void runIndexerFeed(deps).catch((err) => onError?.(err));
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
