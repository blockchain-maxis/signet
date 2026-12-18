import { logger } from '../logger.js';
import type { IndexerConfig } from '../config.js';
import { retentionCutoff } from './retention.js';

export interface PruningStore {
  operation: {
    deleteMany: (args: {
      where: {
        createdAt: { lt: Date };
      };
    }) => Promise<{ count: number }>;
  };
  contractSnapshot: {
    deleteMany: (args: {
      where: {
        capturedAt: { lt: Date };
      };
    }) => Promise<{ count: number }>;
  };
  contract?: {
    findMany: (args?: { select: { id: true } }) => Promise<Array<{ id: string }>>;
  };
  contractInvocation?: {
    findMany: (args: {
      where: { contractId: string };
      orderBy: { createdAt: 'desc' };
      skip: number;
      select: { id: true };
    }) => Promise<Array<{ id: string }>>;
    deleteMany: (args: {
      where: {
        id: { in: string[] };
      };
    }) => Promise<{ count: number }>;
  };
  pairingState?: {
    deleteMany: (args: {
      where: {
        expiresAt: { lt: Date };
      };
    }) => Promise<{ count: number }>;
  };
  contractInvocationGap?: {
    deleteMany: (args: {
      where: {
        detectedAt: { lt: Date };
      };
    }) => Promise<{ count: number }>;
  };
}

export interface PruningResult {
  opsPruned: number;
  snapshotsPruned: number;
  invocationsPruned: number;
  pairingsPruned: number;
  gapsPruned: number;
}

/**
 * Prune historical records older than configured retention windows or exceeding per-contract caps.
 *
 * Policies:
 *  - Operations: delete `Operation` records with `createdAt` older than
 *    `operationsRetentionDays` (default: 90 days). 0 disables pruning.
 *  - ContractSnapshots: delete `ContractSnapshot` records with `capturedAt` older than
 *    `snapshotsRetentionDays` (default: 30 days). 0 disables pruning.
 *  - ContractInvocations: keep at most `invocationsMaxPerContract` rows per contract
 *    (default: 1000). 0 disables pruning.
 *  - ContractInvocationGaps: delete gap rows with `detectedAt` older than
 *    `operationsRetentionDays`. 0 disables pruning.
 */
export async function runPruningWorker(
  store: PruningStore,
  config: Pick<IndexerConfig, 'operationsRetentionDays' | 'snapshotsRetentionDays'> & {
    invocationsMaxPerContract?: number;
  },
  now: Date = new Date(),
): Promise<PruningResult> {
  let opsPruned = 0;
  let snapshotsPruned = 0;
  let invocationsPruned = 0;
  let pairingsPruned = 0;
  let gapsPruned = 0;

  const operationsCutoff = retentionCutoff(config.operationsRetentionDays, now);
  if (operationsCutoff) {
    try {
      const result = await store.operation.deleteMany({
        where: {
          createdAt: { lt: operationsCutoff },
        },
      });
      opsPruned = result.count;
      logger.debug({ opsPruned, cutoff: operationsCutoff.toISOString() }, 'prune.operations');
    } catch (err) {
      logger.error({ error: String(err) }, 'prune.operations_failed');
    }
  }

  const snapshotsCutoff = retentionCutoff(config.snapshotsRetentionDays, now);
  if (snapshotsCutoff) {
    try {
      const result = await store.contractSnapshot.deleteMany({
        where: {
          capturedAt: { lt: snapshotsCutoff },
        },
      });
      snapshotsPruned = result.count;
      logger.debug({ snapshotsPruned, cutoff: snapshotsCutoff.toISOString() }, 'prune.snapshots');
    } catch (err) {
      logger.error({ error: String(err) }, 'prune.snapshots_failed');
    }
  }

  const maxInvocations = config.invocationsMaxPerContract ?? 0;
  if (maxInvocations > 0 && store.contract && store.contractInvocation) {
    try {
      const contracts = await store.contract.findMany({ select: { id: true } });
      for (const contract of contracts) {
        const excess = await store.contractInvocation.findMany({
          where: { contractId: contract.id },
          orderBy: { createdAt: 'desc' },
          skip: maxInvocations,
          select: { id: true },
        });
        if (excess.length > 0) {
          const ids = excess.map((r) => r.id);
          const result = await store.contractInvocation.deleteMany({
            where: { id: { in: ids } },
          });
          invocationsPruned += result.count;
          logger.debug(
            { contractId: contract.id, pruned: result.count, cap: maxInvocations },
            'prune.invocations',
          );
        }
      }
    } catch (err) {
      logger.error({ error: String(err) }, 'prune.invocations_failed');
    }
  }

  if (store.pairingState) {
    // Hardcoded 24h retention for expired pairing states
    const pairingsCutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    try {
      const result = await store.pairingState.deleteMany({
        where: {
          expiresAt: { lt: pairingsCutoff },
        },
      });
      pairingsPruned = result.count;
      if (pairingsPruned > 0) {
        logger.debug({ pairingsPruned, cutoff: pairingsCutoff.toISOString() }, 'prune.pairings');
      }
    } catch (err) {
      logger.error({ error: String(err) }, 'prune.pairings_failed');
    }
  }

  // Gap rows mark the stretches of a contract's invocations that were never
  // read, so a usage count over a window can say it is partial. They follow
  // the operations retention: at the default of 90 days that outlasts the
  // 30-day window a gap can mark, and keeping them longer would only grow the
  // table. docs/INDEXER.md §1 covers a lower retention and longer totals.
  if (operationsCutoff && store.contractInvocationGap) {
    try {
      const result = await store.contractInvocationGap.deleteMany({
        where: {
          detectedAt: { lt: operationsCutoff },
        },
      });
      gapsPruned = result.count;
      logger.debug({ gapsPruned, cutoff: operationsCutoff.toISOString() }, 'prune.gaps');
    } catch (err) {
      logger.error({ error: String(err) }, 'prune.gaps_failed');
    }
  }

  if (
    opsPruned > 0 ||
    snapshotsPruned > 0 ||
    invocationsPruned > 0 ||
    pairingsPruned > 0 ||
    gapsPruned > 0
  ) {
    logger.info(
      { opsPruned, snapshotsPruned, invocationsPruned, pairingsPruned, gapsPruned },
      'prune.summary',
    );
  }

  return { opsPruned, snapshotsPruned, invocationsPruned, pairingsPruned, gapsPruned };
}
