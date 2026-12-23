import { Contract, rpc, xdr } from '@stellar/stellar-sdk';
import { logger } from '../logger.js';
import type { IndexerConfig } from '../config.js';
import { decodeInstanceExecutable, type LedgerEntryLike } from '../contract-executable.js';
import { ledgerEntryToLedgerKey } from './invocations.js';

export interface ExecutableRefreshContract {
  id: string;
  address: string;
  wasmHash: string | null;
  wasmHashCheckedAt: Date | null;
  executableType?: string | null;
}

export interface ExecutableRefreshStore {
  contract: {
    findMany: (args: {
      where: {
        OR: [{ wasmHashCheckedAt: null }, { wasmHashCheckedAt: { lte: Date } }];
      };
      select: {
        id: true;
        address: true;
        wasmHash: true;
        wasmHashCheckedAt: true;
        executableType: true;
      };
    }) => Promise<ExecutableRefreshContract[]>;
    update: (args: {
      where: { id: string };
      data: {
        wasmHash?: string | null;
        wasmHashCheckedAt: Date;
        executableType?: string | null;
      };
    }) => Promise<unknown>;
  };
  contractWasmVersion: {
    upsert: (args: {
      where: {
        contractId_wasmHash: {
          contractId: string;
          wasmHash: string;
        };
      };
      update: Record<string, never>;
      create: {
        contractId: string;
        wasmHash: string;
        observedLedger: number;
      } & Partial<WasmVersionAttribution>;
    }) => Promise<unknown>;
  };
  contractInvocation: {
    findMany: (args: {
      where: {
        contractId: string;
        successful: true;
        createdAt?: { gt: Date };
        changed: { array_contains: string[] };
      };
      orderBy: [{ ledger: 'desc' }, { createdAt: 'desc' }];
      take: number;
      select: { txHash: true; ledger: true; sourceAccount: true };
    }) => Promise<UpgradeCandidate[]>;
  };
}

/** A captured transaction that wrote the contract's instance entry. */
export interface UpgradeCandidate {
  txHash: string;
  ledger: number;
  sourceAccount: string;
}

/** Who put a wasm version there, as stored on `ContractWasmVersion`. */
export interface WasmVersionAttribution {
  upgradeTxHash: string;
  upgradeLedger: number;
  upgradedBy: string;
  attribution: 'deploy' | 'invocation';
}

export interface ExecutableRefreshResult {
  contractsChecked: number;
  wasmChanged: number;
  missingEntries: number;
}

export type SorobanRpcLike = Pick<rpc.Server, 'getLedgerEntries' | 'getTransaction'>;

const BATCH_SIZE = 100;

/**
 * The most captured transactions fetched to attribute one upgrade. Each costs a
 * `getTransaction`; an upgrade sits among the newest writes to the instance
 * entry, so a handful is enough, and more only delays the tick.
 */
export const MAX_UPGRADE_CANDIDATES = 10;

/**
 * Decode a WASM hash hex string from a Soroban LedgerEntryData if it is a WASM contract instance.
 */
export function extractWasmHash(entryData: xdr.LedgerEntryData): string | null {
  try {
    const data = entryData.contractData();
    const val = data.val();
    const instance = val.instance();
    const executable = instance.executable();
    if (executable.switch().name === 'contractExecutableWasm' || executable.switch().value === 0) {
      return executable.wasmHash().toString('hex').toLowerCase();
    }
  } catch {
    // Non-instance or unexpected shape
  }
  return null;
}

/**
 * The instance entry's wasm hash before and after one transaction, read from
 * its result meta: the `ledgerEntryState` that precedes a change is the entry
 * before it, and the last created, updated or restored entry is the entry
 * after. Null when the transaction did not change the entry, or the meta does
 * not decode.
 */
export function instanceWasmChange(
  metaXdr: string | xdr.TransactionMeta,
  instanceKeyB64: string,
): { before: string | null; after: string | null } | null {
  try {
    const meta =
      typeof metaXdr === 'string' ? xdr.TransactionMeta.fromXDR(metaXdr, 'base64') : metaXdr;
    let body: xdr.TransactionMetaV3 | xdr.TransactionMetaV4;
    switch (meta.switch()) {
      case 3:
        body = meta.v3();
        break;
      case 4:
        body = meta.v4();
        break;
      default:
        return null;
    }
    const changes = [
      ...body.txChangesBefore(),
      ...body.operations().flatMap((op) => op.changes()),
      ...body.txChangesAfter(),
    ];

    let before: string | null | undefined;
    let after: string | null | undefined;
    const isInstance = (entry: xdr.LedgerEntry) =>
      ledgerEntryToLedgerKey(entry).toXDR('base64') === instanceKeyB64;

    for (const ch of changes) {
      switch (ch.switch().name) {
        case 'ledgerEntryState': {
          const entry = ch.state();
          // The first state seen is the entry as the transaction found it.
          if (before === undefined && isInstance(entry)) before = extractWasmHash(entry.data());
          break;
        }
        case 'ledgerEntryCreated':
        case 'ledgerEntryUpdated':
        case 'ledgerEntryRestored': {
          const name = ch.switch().name;
          const entry =
            name === 'ledgerEntryCreated'
              ? ch.created()
              : name === 'ledgerEntryUpdated'
                ? ch.updated()
                : ch.restored();
          if (isInstance(entry)) {
            after = extractWasmHash(entry.data());
            if (name !== 'ledgerEntryUpdated' && before === undefined) before = null;
          }
          break;
        }
        default:
          break;
      }
    }

    if (after === undefined) return null;
    return { before: before ?? null, after };
  } catch (err) {
    logger.debug({ error: String(err) }, 'executableRefresh.metaUndecodable');
    return null;
  }
}

/**
 * Finds the captured transaction that changed the contract to `newHash`.
 *
 * Candidates are the contract's successful invocations since the last check
 * whose changed keys include the instance entry, newest first. A match on the
 * key alone is not enough: instance-storage writes touch the same entry. A
 * candidate is confirmed only when its result meta shows the executable was not
 * `newHash` before the transaction and is `newHash` after it. Checking the
 * "after" side alone would credit any storage write made after the upgrade.
 *
 * Returns null when nothing confirms, and on any RPC failure: an attribution
 * is never guessed.
 */
export async function attributeUpgrade(
  rpcClient: Pick<SorobanRpcLike, 'getTransaction'>,
  store: Pick<ExecutableRefreshStore, 'contractInvocation'>,
  contract: ExecutableRefreshContract,
  instanceKeyB64: string,
  newHash: string,
): Promise<WasmVersionAttribution | null> {
  let candidates: UpgradeCandidate[];
  try {
    candidates = await store.contractInvocation.findMany({
      where: {
        contractId: contract.id,
        successful: true,
        ...(contract.wasmHashCheckedAt ? { createdAt: { gt: contract.wasmHashCheckedAt } } : {}),
        changed: { array_contains: [instanceKeyB64] },
      },
      orderBy: [{ ledger: 'desc' }, { createdAt: 'desc' }],
      take: MAX_UPGRADE_CANDIDATES,
      select: { txHash: true, ledger: true, sourceAccount: true },
    });
  } catch (err) {
    logger.warn(
      { contract: contract.address, error: String(err) },
      'executableRefresh.attributionFailed',
    );
    return null;
  }

  for (const candidate of candidates) {
    let tx: Awaited<ReturnType<SorobanRpcLike['getTransaction']>>;
    try {
      tx = await rpcClient.getTransaction(candidate.txHash);
    } catch (err) {
      logger.warn(
        { contract: contract.address, txHash: candidate.txHash, error: String(err) },
        'executableRefresh.attributionFailed',
      );
      return null;
    }
    // A newer candidate that cannot be read could be the upgrade, so an older
    // match would be a guess.
    if (tx.status !== rpc.Api.GetTransactionStatus.SUCCESS || !tx.resultMetaXdr) {
      logger.warn(
        { contract: contract.address, txHash: candidate.txHash, status: tx.status },
        'executableRefresh.attributionFailed',
      );
      return null;
    }

    const change = instanceWasmChange(tx.resultMetaXdr, instanceKeyB64);
    if (change && change.after === newHash && change.before !== newHash) {
      return {
        upgradeTxHash: candidate.txHash,
        upgradeLedger: candidate.ledger,
        upgradedBy: candidate.sourceAccount,
        attribution: 'invocation',
      };
    }
  }

  logger.info(
    { contract: contract.address, to: newHash, candidates: candidates.length },
    'executableRefresh.upgradeUnattributed',
  );
  return null;
}

/**
 * Periodically refresh contract executables from Soroban RPC to backfill missing hashes
 * and detect upgrades on-chain.
 */
export async function runExecutableRefreshWorker(
  rpcClient: SorobanRpcLike,
  config: IndexerConfig,
  store: ExecutableRefreshStore,
  now = new Date(),
): Promise<ExecutableRefreshResult> {
  const cutoff = new Date(now.getTime() - config.executableRefreshIntervalMs);

  const contracts = await store.contract.findMany({
    where: {
      OR: [{ wasmHashCheckedAt: null }, { wasmHashCheckedAt: { lte: cutoff } }],
    },
    select: {
      id: true,
      address: true,
      wasmHash: true,
      wasmHashCheckedAt: true,
      executableType: true,
    },
  });

  if (contracts.length === 0) {
    return { contractsChecked: 0, wasmChanged: 0, missingEntries: 0 };
  }

  let wasmChanged = 0;
  let missingEntries = 0;

  for (let i = 0; i < contracts.length; i += BATCH_SIZE) {
    const batch = contracts.slice(i, i + BATCH_SIZE);

    // Map base64 ledger key -> contract item and footprint key
    const keyMap = new Map<string, { contract: ExecutableRefreshContract; key: xdr.LedgerKey }>();
    const keys: xdr.LedgerKey[] = [];

    for (const item of batch) {
      try {
        const key = new Contract(item.address).getFootprint();
        const b64 = key.toXDR('base64');
        keyMap.set(b64, { contract: item, key });
        keys.push(key);
      } catch (err) {
        logger.warn(
          { contract: item.address, error: String(err) },
          'executableRefresh.invalidAddress',
        );
      }
    }

    if (keys.length === 0) continue;

    let response: Awaited<ReturnType<SorobanRpcLike['getLedgerEntries']>>;
    try {
      response = await (
        rpcClient.getLedgerEntries as unknown as (...k: xdr.LedgerKey[]) => Promise<any>
      )(...keys);
    } catch (err) {
      logger.error({ error: String(err), count: keys.length }, 'executableRefresh.rpcFailed');
      continue;
    }

    const latestLedger = response.latestLedger ?? 0;
    const entries = response.entries ?? [];

    // Track which contracts in this batch were returned by RPC
    const foundKeys = new Set<string>();

    for (const entry of entries) {
      let keyB64: string;
      if (typeof entry.key === 'string') {
        keyB64 = entry.key;
      } else if (entry.key && typeof (entry.key as any).toXDR === 'function') {
        keyB64 = (entry.key as any).toXDR('base64');
      } else {
        continue;
      }

      const item = keyMap.get(keyB64);
      if (!item) continue;

      foundKeys.add(keyB64);
      const { contract, key } = item;
      const execInfo = decodeInstanceExecutable([entry as LedgerEntryLike], key);

      try {
        const updateData: {
          wasmHashCheckedAt: Date;
          wasmHash?: string | null;
          executableType?: string | null;
        } = {
          wasmHashCheckedAt: now,
        };

        if (execInfo?.type === 'wasm') {
          const newHash = execInfo.wasmHash;
          const oldHash = contract.wasmHash;
          const hashChanged = newHash !== oldHash;
          const typeChanged = contract.executableType !== 'wasm';

          if (hashChanged) {
            logger.info(
              { contract: contract.address, from: oldHash, to: newHash },
              'deployments.wasmChanged',
            );

            const attribution = await attributeUpgrade(rpcClient, store, contract, keyB64, newHash);

            // Version row first (idempotent upsert on the unique key, so a
            // rollback to an earlier hash adds no row), then the Contract row.
            // If the second write fails, the next tick still sees the old hash,
            // re-detects the change and retries; the reverse order would lose
            // the version permanently.
            await store.contractWasmVersion.upsert({
              where: {
                contractId_wasmHash: {
                  contractId: contract.id,
                  wasmHash: newHash,
                },
              },
              update: {},
              create: {
                contractId: contract.id,
                wasmHash: newHash,
                observedLedger: latestLedger,
                ...attribution,
              },
            });

            updateData.wasmHash = newHash;
          }

          if (typeChanged) {
            updateData.executableType = 'wasm';
          }

          await store.contract.update({
            where: { id: contract.id },
            data: updateData,
          });

          if (hashChanged) {
            wasmChanged++;
          }
        } else if (execInfo?.type === 'stellar_asset') {
          const typeChanged = contract.executableType !== 'stellar_asset';
          if (typeChanged) {
            updateData.executableType = 'stellar_asset';
          }

          await store.contract.update({
            where: { id: contract.id },
            data: updateData,
          });
        } else {
          // Hash unchanged (or non-instance / archived executable) -> bump check timestamp
          await store.contract.update({
            where: { id: contract.id },
            data: updateData,
          });
        }
      } catch (err) {
        // One bad row must not abort the tick (pruning and the cursor write
        // run after this worker); it stays due and is retried next tick.
        logger.error(
          { contract: contract.address, error: String(err) },
          'executableRefresh.contractFailed',
        );
      }
    }

    // Process missing entries (archived or not found)
    for (const [keyB64, item] of keyMap.entries()) {
      if (!foundKeys.has(keyB64)) {
        missingEntries++;
        try {
          await store.contract.update({
            where: { id: item.contract.id },
            data: {
              wasmHashCheckedAt: now,
            },
          });
        } catch (err) {
          logger.error(
            { contract: item.contract.address, error: String(err) },
            'executableRefresh.contractFailed',
          );
        }
      }
    }
  }

  return {
    contractsChecked: contracts.length,
    wasmChanged,
    missingEntries,
  };
}
