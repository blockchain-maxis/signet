import { Address, StrKey, xdr, rpc } from '@stellar/stellar-sdk';
import { Prisma } from '@signet/db';
import { callEdgesFromTransaction, eventContractIds, invokedFunction, type CallEdge } from '@signet/visualiser';
import { logger } from '../logger.js';
import { sleep } from '../stellar.js';
import { withRetry } from '../retry.js';
import type { IndexerConfig } from '../config.js';

const RATE_LIMIT_DELAY_MS = 100;
const RETRY_LABEL = 'invocations.soroban';
const EVENTS_PAGE_LIMIT = 100;

/** A tracked contract as far as the invocations worker is concerned. */
export interface InvocationsContract {
  id: string;
  address: string;
  wasmHash: string | null;
  /** The ledger this contract's events have been read through; null before its first read. */
  invocationsReadThrough: number | null;
}

/** Fields written to a `ContractInvocation` row on create. */
export interface ContractInvocationCreate {
  id: string;
  contractId: string;
  txHash: string;
  ledger: number;
  createdAt: Date;
  sourceAccount: string;
  function: string | null;
  successful: boolean;
  wasmHash: string | null;
  readOnly: string[];
  readWrite: string[];
  changed: string[] | Prisma.NullableJsonNullValueInput | Prisma.InputJsonValue;
  /** Cross-contract call edges out of this contract (#516); null if they could not be decoded. */
  callEdges?: Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput;
  eventsContractIds: string[];
}

/** Fields refreshed on an existing `ContractInvocation` row. */
export interface ContractInvocationUpdate {
  function: string | null;
  successful: boolean;
  wasmHash: string | null;
  readOnly: string[];
  readWrite: string[];
  changed: string[] | Prisma.NullableJsonNullValueInput | Prisma.InputJsonValue;
  callEdges: Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput;
  eventsContractIds: string[];
}

/**
 * Persistence surface the invocations worker needs — an injectable seam
 * following the ActivityStore and OperationsStore pattern.
 */
export interface InvocationsStore {
  contract: {
    findMany: (args?: {
      select?: { id: true; address: true; wasmHash: true; invocationsReadThrough: true };
    }) => Promise<InvocationsContract[]>;
    update: (args: {
      where: { id: string };
      data: { invocationsReadThrough: number };
    }) => Promise<unknown>;
  };
  contractInvocation: {
    findFirst: (args: {
      where: { contractId: string };
      orderBy: { createdAt: 'desc' };
      select: { txHash: true; ledger: true };
    }) => Promise<{ txHash: string; ledger: number } | null>;
    upsert: (args: {
      where: { id: string };
      update: ContractInvocationUpdate;
      create: ContractInvocationCreate;
    }) => Promise<unknown>;
  };
  contractInvocationGap: {
    createMany: (args: {
      data: Array<{ contractId: string; fromLedger: number; toLedger: number }>;
      skipDuplicates: true;
    }) => Promise<{ count: number }>;
    updateMany: (args: {
      where: { contractId: string; fromLedger: number; toLedger: { lt: number } };
      data: { toLedger: number; detectedAt: Date };
    }) => Promise<{ count: number }>;
  };
}

export interface InvocationsResult {
  invocationsUpserted: number;
  contractsScanned: number;
  /** New `ContractInvocationGap` rows this run. */
  gapsRecorded: number;
}

export type SorobanInvocationsRpc = Pick<rpc.Server, 'getLatestLedger' | 'getEvents' | 'getTransaction'>;

/**
 * Convert a raw LedgerEntry into its corresponding LedgerKey XDR object.
 */
export function ledgerEntryToLedgerKey(entry: xdr.LedgerEntry): xdr.LedgerKey {
  const data = entry.data();
  const arm = (data as any).arm ? (data as any).arm() : data.switch().name;
  switch (arm) {
    case 'account':
      return xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: data.account().accountId() }));
    case 'trustLine':
    case 'trustline':
      return xdr.LedgerKey.trustline(
        new xdr.LedgerKeyTrustLine({
          accountId: data.trustLine().accountId(),
          asset: data.trustLine().asset(),
        }),
      );
    case 'offer':
      return xdr.LedgerKey.offer(
        new xdr.LedgerKeyOffer({
          sellerId: data.offer().sellerId(),
          offerId: data.offer().offerId(),
        }),
      );
    case 'data':
      return xdr.LedgerKey.data(
        new xdr.LedgerKeyData({
          accountId: data.data().accountId(),
          dataName: data.data().dataName(),
        }),
      );
    case 'claimableBalance':
      return xdr.LedgerKey.claimableBalance(
        new xdr.LedgerKeyClaimableBalance({
          balanceId: data.claimableBalance().balanceId(),
        }),
      );
    case 'liquidityPool':
      return xdr.LedgerKey.liquidityPool(
        new xdr.LedgerKeyLiquidityPool({
          liquidityPoolId: data.liquidityPool().liquidityPoolId(),
        }),
      );
    case 'contractData':
      return xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: data.contractData().contract(),
          key: data.contractData().key(),
          durability: data.contractData().durability(),
        }),
      );
    case 'contractCode':
      return xdr.LedgerKey.contractCode(
        new xdr.LedgerKeyContractCode({
          hash: data.contractCode().hash(),
        }),
      );
    case 'configSetting': {
      const cs = data.configSetting() as any;
      const configSettingId = cs.configSettingId ? cs.configSettingId() : cs;
      return xdr.LedgerKey.configSetting(
        new xdr.LedgerKeyConfigSetting({
          configSettingId,
        }),
      );
    }
    case 'ttl':
      return xdr.LedgerKey.ttl(
        new xdr.LedgerKeyTtl({
          keyHash: data.ttl().keyHash(),
        }),
      );
    default:
      throw new Error(`Unsupported LedgerEntry arm: ${arm}`);
  }
}

/**
 * Extract declared read-only and read-write footprint keys from transaction envelope sorobanData.
 */
export function extractFootprint(tx: xdr.Transaction): { readOnly: string[]; readWrite: string[] } {
  try {
    const ext = tx.ext();
    const extArm = (ext as any).arm ? (ext as any).arm() : (ext as any).switch?.()?.name;
    if (extArm === 'sorobanData' || (ext as any).sorobanData) {
      const sorobanData = ext.sorobanData();
      const fp = sorobanData.resources().footprint();
      return {
        readOnly: fp.readOnly().map((k) => k.toXDR('base64')),
        readWrite: fp.readWrite().map((k) => k.toXDR('base64')),
      };
    }
  } catch {
    // Ext without sorobanData or malformed
  }
  return { readOnly: [], readWrite: [] };
}

/**
 * Extract modified ledger keys from transaction result meta (supporting v3 and v4).
 * Returns base64 LedgerKeys or null if meta was unavailable or invalid.
 */
export function extractChangedKeys(metaXdr: string | xdr.TransactionMeta): string[] | null {
  try {
    const meta = typeof metaXdr === 'string' ? xdr.TransactionMeta.fromXDR(metaXdr, 'base64') : metaXdr;
    const changedKeys = new Set<string>();

    const processChanges = (changes: xdr.LedgerEntryChange[]) => {
      for (const ch of changes) {
        // A single unsupported LedgerKey arm (e.g. configSetting, which
        // ledgerEntryToLedgerKey doesn't cover) must not discard every other
        // key already collected for this transaction — `changed: null` means
        // "meta wasn't available", not "one entry type wasn't recognized".
        try {
          // The real LedgerEntryChangeType arm names are the full XDR enum
          // members (`ledgerEntryCreated`, `ledgerEntryUpdated`,
          // `ledgerEntryRemoved`, `ledgerEntryState`, `ledgerEntryRestored`),
          // not their bare suffixes. A presence-check like `(ch as any).created`
          // is useless as a fallback: the accessor method exists on every
          // instance regardless of which arm is active (it throws "not set"
          // when called on the wrong one), so it is always truthy and would
          // silently misclassify every change as a create.
          switch (ch.switch().name) {
            case 'ledgerEntryCreated':
              changedKeys.add(ledgerEntryToLedgerKey(ch.created()).toXDR('base64'));
              break;
            case 'ledgerEntryUpdated':
              changedKeys.add(ledgerEntryToLedgerKey(ch.updated()).toXDR('base64'));
              break;
            case 'ledgerEntryRemoved':
              // removed() already returns a LedgerKey, not a LedgerEntry.
              changedKeys.add(ch.removed().toXDR('base64'));
              break;
            case 'ledgerEntryRestored':
              changedKeys.add(ledgerEntryToLedgerKey(ch.restored()).toXDR('base64'));
              break;
            case 'ledgerEntryState':
              // The entry was read, not changed — nothing to record.
              break;
          }
        } catch (err) {
          logger.debug({ error: String(err) }, 'invocations.unsupportedLedgerEntryArm');
        }
      }
    };

    // `meta.switch()` is the raw discriminant (an int for TransactionMeta), so
    // `.name` on it is undefined; `.arm()` resolves the actual arm identifier
    // and is what must be switched on. Checking `arm === 'v3'` first with an
    // `|| (meta as any).v3` fallback is a trap: `.v3` is a bound accessor
    // method that exists on every TransactionMeta instance regardless of
    // which arm is active, so it is always truthy and the v3 branch would
    // wrongly run — and throw — for every v4 meta (the current, common case),
    // since the else-if for v4 is then never reached.
    switch (meta.switch()) {
      case 3: {
        const v3 = meta.v3();
        processChanges(v3.txChangesBefore());
        for (const op of v3.operations()) {
          processChanges(op.changes());
        }
        processChanges(v3.txChangesAfter());
        return Array.from(changedKeys);
      }
      case 4: {
        const v4 = meta.v4();
        processChanges(v4.txChangesBefore());
        for (const op of v4.operations()) {
          processChanges(op.changes());
        }
        processChanges(v4.txChangesAfter());
        return Array.from(changedKeys);
      }
      default:
        return [];
    }
  } catch (err) {
    logger.debug({ error: String(err) }, 'invocations.extractChangedKeysFailed');
    return null;
  }
}

/**
 * Extract the contract IDs that emitted contract events in this transaction's
 * operations. v4 transaction-level events are the native SAC's fee
 * charge/refund on every transaction and diagnostic events are not reliably
 * returned, so neither counts — the same rule call-edge evidence uses.
 */
export function extractEventsContractIds(metaXdr: string | xdr.TransactionMeta): string[] {
  try {
    return eventContractIds(metaXdr);
  } catch {
    return [];
  }
}

/**
 * Extract source account public key (G...) from transaction envelope.
 */
export function extractSourceAccount(envelope: xdr.TransactionEnvelope): string {
  const arm = (envelope as any).arm ? (envelope as any).arm() : (envelope as any).switch?.()?.name;
  let tx: xdr.Transaction;
  if (arm === 'v1' || (envelope as any).v1) {
    tx = envelope.v1().tx();
  } else if (arm === 'feeBump' || (envelope as any).feeBump) {
    const inner = envelope.feeBump().tx().innerTx();
    tx = inner.v1().tx();
  } else if (arm === 'v0' || (envelope as any).v0) {
    return StrKey.encodeEd25519PublicKey(envelope.v0().tx().sourceAccountEd25519());
  } else {
    throw new Error(`Unsupported envelope arm: ${arm}`);
  }
  const sa = tx.sourceAccount();
  const saArm = (sa as any).arm ? (sa as any).arm() : (sa as any).switch?.()?.name;
  if (saArm === 'ed25519' || (sa as any).ed25519) {
    return StrKey.encodeEd25519PublicKey(sa.ed25519());
  } else if (saArm === 'med25519' || (sa as any).med25519) {
    return StrKey.encodeMed25519PublicKey(sa.med25519().ed25519());
  }
  return StrKey.encodeEd25519PublicKey(sa.value() as Buffer);
}

/**
 * Extract top-level invoked function name if the target of invokeHostFunction is this contract.
 * Invocations where the contract is reached only as a sub-call return null; the worker then
 * falls back to the auth tree (`invokedFunction`), which names authorised sub-calls.
 */
export function extractFunctionName(tx: xdr.Transaction, contractAddress: string): string | null {
  try {
    for (const op of tx.operations()) {
      const body = op.body();
      const bodyArm = (body as any).arm ? (body as any).arm() : (body as any).switch?.()?.name;
      if (bodyArm === 'invokeHostFunctionOp' || (body as any).invokeHostFunctionOp) {
        const hostFn = body.invokeHostFunctionOp().hostFunction();
        const hostFnArm = (hostFn as any).arm ? (hostFn as any).arm() : (hostFn as any).switch?.()?.name;
        if (hostFnArm === 'invokeContract' || (hostFn as any).invokeContract) {
          const inv = hostFn.invokeContract();
          const target = Address.fromScAddress(inv.contractAddress()).toString();
          if (target === contractAddress) {
            return inv.functionName().toString();
          }
        }
      }
    }
  } catch {
    // Non-invoke op or malformed structure
  }
  return null;
}

/** Run a pure decoder; a malformed structure yields null rather than dropping the row. */
function safely<T>(decode: () => T): T | null {
  try {
    return decode();
  } catch (err) {
    logger.debug({ error: String(err) }, 'invocations.decodeFailed');
    return null;
  }
}

/**
 * Per-contract invocation index capture worker.
 *
 * Discovers recent transactions for tracked contracts via RPC `getEvents` (documenting
 * the blind spot for event-less calls) and fetches full transaction details via `getTransaction`.
 * Decodes declared footprints, result meta state changes, function names (top-level, or from
 * the auth tree for authorised sub-calls), and cross-contract call edges (#516).
 */
export async function runInvocationsWorker(
  soroban: SorobanInvocationsRpc,
  config: Pick<IndexerConfig, 'eventWindowLedgers'>,
  store: InvocationsStore,
): Promise<InvocationsResult> {
  const contracts = await store.contract.findMany({
    select: { id: true, address: true, wasmHash: true, invocationsReadThrough: true },
  });

  let invocationsUpserted = 0;
  let gapsRecorded = 0;
  let latestLedger = 0;
  try {
    const latestInfo = await withRetry(() => soroban.getLatestLedger(), { label: RETRY_LABEL });
    latestLedger = latestInfo.sequence;
  } catch (err) {
    logger.error({ error: String(err) }, 'invocations.latestLedgerFailed');
    return { invocationsUpserted: 0, contractsScanned: 0, gapsRecorded: 0 };
  }

  for (const contract of contracts) {
    let stored = 0;
    try {
      const lastInv = await store.contractInvocation.findFirst({
        where: { contractId: contract.id },
        orderBy: { createdAt: 'desc' },
        select: { txHash: true, ledger: true },
      });

      let startLedger: number;
      if (lastInv && lastInv.ledger > 0) {
        startLedger = lastInv.ledger + 1;
        if (latestLedger - startLedger > config.eventWindowLedgers) {
          startLedger = Math.max(1, latestLedger - config.eventWindowLedgers);
        }
      } else {
        startLedger = Math.max(1, latestLedger - config.eventWindowLedgers);
      }

      if (startLedger > latestLedger) {
        continue;
      }

      // Earlier runs read this contract up to its newest stored invocation and
      // up to its read-through. What lies between there and the start was never
      // read: a gap (docs/INDEXER.md §1). Without a read-through, on a first
      // read or for a contract from before the column, none is recorded.
      const savedReadThrough = contract.invocationsReadThrough;
      let gap: { fromLedger: number; toLedger: number } | null = null;
      if (savedReadThrough !== null) {
        const fromLedger = Math.max(lastInv?.ledger ?? 0, savedReadThrough) + 1;
        if (fromLedger < startLedger) gap = { fromLedger, toLedger: startLedger - 1 };
      }

      const eventsRes = await withRetry(
        () =>
          soroban.getEvents({
            startLedger,
            filters: [{ type: 'contract', contractIds: [contract.address] }],
            limit: EVENTS_PAGE_LIMIT,
          }),
        { label: RETRY_LABEL },
      );
      await sleep(RATE_LIMIT_DELAY_MS);

      // Written only once the read past it has worked: when it fails, the
      // read-through stays behind and the next run records the gap instead.
      if (gap && (await recordGap(store, contract, gap.fromLedger, gap.toLedger))) {
        gapsRecorded++;
      }

      const events = eventsRes.events ?? [];
      // How far this read got: a full page can end part-way through a ledger,
      // so only up to the ledger before its last event's; otherwise up to the
      // tip of the node that answered, which can trail `latestLedger`.
      const readThroughNow =
        events.length >= EVENTS_PAGE_LIMIT
          ? events[events.length - 1]!.ledger - 1
          : (eventsRes.latestLedger ?? latestLedger);

      // Collect unique transaction hashes
      const txHashes: string[] = [];
      const seen = new Set<string>();
      for (const ev of events) {
        if (ev.txHash && !seen.has(ev.txHash)) {
          seen.add(ev.txHash);
          txHashes.push(ev.txHash);
        }
      }

      for (const txHash of txHashes) {
        let txRes: rpc.Api.GetTransactionResponse;
        try {
          txRes = await withRetry(
            () => soroban.getTransaction(txHash),
            { label: RETRY_LABEL },
          );
        } catch (err) {
          logger.warn({ txHash, error: String(err) }, 'invocations.getTransactionFailed');
          continue;
        }
        await sleep(RATE_LIMIT_DELAY_MS);

        if (txRes.status === 'NOT_FOUND' || (txRes as any).status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
          logger.debug({ txHash, contract: contract.address }, 'invocations.txExpired');
          continue;
        }

        const rawEnv = (txRes as any).envelopeXdr;
        if (!rawEnv) {
          logger.warn({ txHash }, 'invocations.missingEnvelopeXdr');
          continue;
        }

        let envelope: xdr.TransactionEnvelope;
        try {
          envelope = typeof rawEnv === 'string'
            ? xdr.TransactionEnvelope.fromXDR(rawEnv, 'base64')
            : rawEnv;
        } catch (err) {
          logger.warn({ txHash, error: String(err) }, 'invocations.malformedEnvelopeXdr');
          continue;
        }

        let tx: xdr.Transaction;
        try {
          const envArm = (envelope as any).arm ? (envelope as any).arm() : (envelope as any).switch?.()?.name;
          if (envArm === 'v1' || (envelope as any).v1) {
            tx = envelope.v1().tx();
          } else if (envArm === 'feeBump' || (envelope as any).feeBump) {
            tx = envelope.feeBump().tx().innerTx().v1().tx();
          } else {
            logger.warn({ txHash, arm: envArm }, 'invocations.unsupportedEnvelopeArm');
            continue;
          }
        } catch (err) {
          logger.warn({ txHash, error: String(err) }, 'invocations.malformedTxStructure');
          continue;
        }

        let sourceAccount: string;
        try {
          sourceAccount = extractSourceAccount(envelope);
        } catch (err) {
          logger.warn({ txHash, error: String(err) }, 'invocations.failedToExtractSourceAccount');
          continue;
        }

        const { readOnly, readWrite } = extractFootprint(tx);
        const fnName = extractFunctionName(tx, contract.address) ?? safely(() => invokedFunction(envelope, contract.address));
        const metaXdr = (txRes as any).resultMetaXdr;
        const changedKeys = metaXdr ? extractChangedKeys(metaXdr) : null;
        const changed = changedKeys ?? Prisma.DbNull;
        const eventsContractIds = metaXdr ? extractEventsContractIds(metaXdr) : [];
        const rawCallEdges = safely(() => callEdgesFromTransaction(envelope, metaXdr ?? null, contract.address));
        const callEdges = (rawCallEdges as unknown as Prisma.InputJsonValue) ?? Prisma.DbNull;

        const createdAt = txRes.createdAt
          ? typeof txRes.createdAt === 'number'
            ? new Date(txRes.createdAt * 1000)
            : !isNaN(Number(txRes.createdAt))
              ? new Date(Number(txRes.createdAt) * 1000)
              : new Date(txRes.createdAt)
          : new Date();

        const successful =
          txRes.status === 'SUCCESS' || (txRes as any).status === rpc.Api.GetTransactionStatus.SUCCESS;

        const id = `${txHash}:${contract.id}`;

        await store.contractInvocation.upsert({
          where: { id },
          update: {
            function: fnName,
            successful,
            wasmHash: contract.wasmHash,
            readOnly,
            readWrite,
            changed,
            callEdges,
            eventsContractIds,
          },
          create: {
            id,
            contractId: contract.id,
            txHash,
            ledger: (txRes as any).ledger ?? 0,
            createdAt,
            sourceAccount,
            function: fnName,
            successful,
            wasmHash: contract.wasmHash,
            readOnly,
            readWrite,
            changed,
            callEdges,
            eventsContractIds,
          },
        });
        stored++;
      }

      // Saved last, so a run that fails part-way leaves it behind and the
      // next run takes the stretch in again.
      await store.contract.update({
        where: { id: contract.id },
        data: { invocationsReadThrough: readThroughNow },
      });
    } catch (err) {
      logger.error({ contract: contract.address, error: String(err) }, 'invocations.contractScanFailed');
    }
    invocationsUpserted += stored;
  }

  return { invocationsUpserted, contractsScanned: contracts.length, gapsRecorded };
}

/**
 * Write the ledgers `fromLedger`..`toLedger` (inclusive) as a gap for one
 * contract, and log it. Returns true when the row is new.
 *
 * The same `fromLedger` comes back only when the contract's last run failed
 * after writing its gap, before saving its read-through. The ledgers that run
 * fetched were not stored, so the existing row is extended to the new edge, and
 * `detectedAt` moves with it to keep the `toLedger` to `detectedAt` relation
 * that docs/INDEXER.md §1 relies on.
 */
async function recordGap(
  store: InvocationsStore,
  contract: InvocationsContract,
  fromLedger: number,
  toLedger: number,
): Promise<boolean> {
  const { count } = await store.contractInvocationGap.createMany({
    data: [{ contractId: contract.id, fromLedger, toLedger }],
    skipDuplicates: true,
  });
  if (count > 0) {
    logger.warn({ contract: contract.address, fromLedger, toLedger }, 'invocations.gap');
    return true;
  }
  const extended = await store.contractInvocationGap.updateMany({
    where: { contractId: contract.id, fromLedger, toLedger: { lt: toLedger } },
    data: { toLedger, detectedAt: new Date() },
  });
  if (extended.count > 0) {
    logger.debug({ contract: contract.address, fromLedger, toLedger }, 'invocations.gapExtended');
  }
  return false;
}
