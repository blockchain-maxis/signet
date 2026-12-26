import { Address, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import {
  ATTESTATION_METHODS,
  ATTESTATION_VERDICTS,
  attestationVariantToDb,
  type AttestationMethod,
  type AttestationVerdict,
} from '@signet/types';
import type { IndexerConfig } from '../config.js';
import { scopedId } from '../cursor-id.js';
import { logger } from '../logger.js';
import { createVerifierReader, type VerifierReader } from '../registry-read.js';
import { withRetry } from '../retry.js';

/**
 * Verification worker (#1219): the attestation registry's events, kept in
 * Postgres.
 *
 * Only the `attested` event names the transaction that carries a signature.
 * The contract's `get` does not, it forgets revoked and evicted records, and
 * RPC serves events for a few hours at most. So every verdict becomes a row
 * here, and a later one marks it superseded or revoked instead of deleting it.
 *
 * Not to be confused with the `attestation` worker, which reads the *identity*
 * registry's handle claims.
 */

const CURSOR = 'verification';

/** The most the RPC hands back for one `getEvents` call. */
const EVENTS_PAGE_LIMIT = 200;

/** Pages read per tick, so that a flood cannot hold up the workers behind this one. */
export const MAX_EVENT_PAGES_PER_TICK = 10;

interface AttestedEvent {
  kind: 'attested';
  wasmHash: string;
  verifier: string;
  method: string;
  result: string;
  reason: number;
  sourceUri: string;
  sourceSha256: string | null;
  buildImage: string;
  bundleHash: string | null;
}

export type VerificationEvent =
  | AttestedEvent
  | { kind: 'revoked'; wasmHash: string; verifier: string; method: string }
  | { kind: 'verifier_registered'; verifier: string; handle: string }
  | { kind: 'verifier_suspended'; verifier: string }
  | { kind: 'verifier_unsuspended'; verifier: string };

/** Which record an event is about: the contract keeps one per key. */
interface RecordKey {
  registryContractId: string;
  wasmHash: string;
  verifier: string;
  method: string;
}

export interface AttestationRow extends RecordKey, Omit<AttestedEvent, 'kind'> {
  id: string;
  handle: string;
  ledger: number;
  txHash: string;
  createdAt: Date;
}

/** The slice of the Prisma client this worker uses. Tests pass a fake. */
export interface VerificationTables {
  verificationAttestation: {
    createMany(args: { data: AttestationRow[]; skipDuplicates: true }): Promise<{ count: number }>;
    updateMany(args: {
      where: RecordKey & {
        id?: { not: string };
        ledger: { lte: number };
        supersededAt: null;
        revokedAt: null;
      };
      data: { supersededAt: Date } | { revokedAt: Date; revokeTxHash: string };
    }): Promise<{ count: number }>;
    findFirst(args: { where: RecordKey & { revokeTxHash: string } }): Promise<unknown>;
  };
  verifier: {
    findUnique(args: {
      where: { registryContractId_address: { registryContractId: string; address: string } };
    }): Promise<{ handle: string } | null>;
    upsert(args: {
      where: { registryContractId_address: { registryContractId: string; address: string } };
      update: { handle?: string; suspended?: boolean };
      create: VerifierRow;
    }): Promise<unknown>;
  };
}

export interface VerifierRow {
  registryContractId: string;
  address: string;
  handle: string;
  registeredLedger: number | null;
  registeredTxHash: string | null;
  suspended: boolean;
}

export interface VerificationStore extends VerificationTables {
  $transaction<T>(fn: (tx: VerificationTables) => Promise<T>): Promise<T>;
  indexerCursor: {
    findUnique(args: { where: { id: string } }): Promise<{ lastLedger: number } | null>;
    upsert(args: {
      where: { id: string };
      update: { lastLedger: number };
      create: { id: string; lastLedger: number };
    }): Promise<unknown>;
  };
}

const hex32 = (value: unknown): string | null =>
  value instanceof Uint8Array && value.length === 32 ? Buffer.from(value).toString('hex') : null;

/** A contract enum arrives as `['Sep58Rebuild']`. */
function variant<T extends AttestationMethod | AttestationVerdict>(
  value: unknown,
  known: readonly T[],
): string | null {
  const name = Array.isArray(value) ? value[0] : null;
  const found = known.find((v) => v === name);
  return found ? attestationVariantToDb(found) : null;
}

const accountOf = (value: xdr.ScVal): string => Address.fromScVal(value).toString();

/** The event as the registry publishes it, or null when it is not one this reads. */
export function decodeVerificationEvent(
  topics: xdr.ScVal[],
  value: xdr.ScVal,
): VerificationEvent | null {
  try {
    const kind: unknown = scValToNative(topics[0]!);
    switch (kind) {
      case 'verifier_registered': {
        const handle: unknown = scValToNative(value);
        if (typeof handle !== 'string' || !handle) return null;
        return { kind, verifier: accountOf(topics[1]!), handle };
      }
      case 'verifier_suspended':
      case 'verifier_unsuspended':
        return { kind, verifier: accountOf(topics[1]!) };
      case 'attested':
      case 'revoked': {
        const wasmHash = hex32(scValToNative(topics[1]!));
        const verifier = accountOf(topics[2]!);
        if (!wasmHash) return null;
        if (kind === 'revoked') {
          const method = variant(scValToNative(value), ATTESTATION_METHODS);
          return method ? { kind, wasmHash, verifier, method } : null;
        }
        const att = scValToNative(value) as Record<string, unknown>;
        const method = variant(att.method, ATTESTATION_METHODS);
        const result = variant(att.result, ATTESTATION_VERDICTS);
        if (!method || !result || hex32(att.wasm_hash) !== wasmHash) return null;
        if (typeof att.reason !== 'number') return null;
        if (typeof att.source_uri !== 'string' || typeof att.build_image !== 'string') return null;
        return {
          kind,
          wasmHash,
          verifier,
          method,
          result,
          reason: att.reason,
          sourceUri: att.source_uri,
          sourceSha256: hex32(att.source_sha256),
          buildImage: att.build_image,
          bundleHash: hex32(att.bundle_hash),
        };
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/** Where an event sits on the chain. */
export interface EventPosition {
  /** `{txHash}:{eventIndex}`. */
  id: string;
  txHash: string;
  ledger: number;
  closedAt: Date;
}

/** RPC event ids end in the event's index: `0000…-0000000003`. */
export function eventPosition(
  e: Pick<rpc.Api.EventResponse, 'id' | 'txHash' | 'ledger' | 'ledgerClosedAt'>,
): EventPosition {
  const index = Number(e.id.slice(e.id.lastIndexOf('-') + 1));
  return {
    id: `${e.txHash}:${index}`,
    txHash: e.txHash,
    ledger: e.ledger,
    closedAt: new Date(e.ledgerClosedAt),
  };
}

/** Applies one event. Applying it again changes nothing. */
export async function applyVerificationEvent(
  store: VerificationStore,
  registryContractId: string,
  reader: VerifierReader,
  event: VerificationEvent,
  at: EventPosition,
): Promise<void> {
  const address = event.verifier;
  const where = { registryContractId_address: { registryContractId, address } };

  /** The stored handle, or the registry's own when the registration was never seen. */
  async function verifierHandle(): Promise<string> {
    const known = await store.verifier.findUnique({ where });
    if (known) return known.handle;
    const info = await reader.getVerifier(address);
    // Registrations are never deleted, so this is a read that went wrong.
    if (!info) throw new Error(`the registry has no verifier ${address}, which signed an event`);
    const { handle, registeredLedger, suspended } = info;
    await store.verifier.upsert({
      where,
      update: {},
      create: {
        registryContractId,
        address,
        handle,
        registeredLedger,
        registeredTxHash: null,
        suspended,
      },
    });
    return handle;
  }

  if (event.kind === 'verifier_registered') {
    // Registering again moves the handle and keeps the first registration.
    await store.verifier.upsert({
      where,
      update: { handle: event.handle },
      create: {
        registryContractId,
        address,
        handle: event.handle,
        registeredLedger: at.ledger,
        registeredTxHash: at.txHash,
        suspended: false,
      },
    });
    return;
  }

  if (event.kind === 'verifier_suspended' || event.kind === 'verifier_unsuspended') {
    const suspended = event.kind === 'verifier_suspended';
    const handle = await verifierHandle();
    await store.verifier.upsert({
      where,
      update: { suspended },
      create: {
        registryContractId,
        address,
        handle,
        registeredLedger: null,
        registeredTxHash: null,
        suspended,
      },
    });
    return;
  }

  const { wasmHash, verifier, method } = event;
  const key: RecordKey = { registryContractId, wasmHash, verifier, method };
  const current = { ...key, ledger: { lte: at.ledger }, supersededAt: null, revokedAt: null };

  if (event.kind === 'revoked') {
    // A replay must not revoke a record attested since, in the same ledger.
    const applied = await store.verificationAttestation.findFirst({
      where: { ...key, revokeTxHash: at.txHash },
    });
    if (applied) return;
    await store.verificationAttestation.updateMany({
      where: current,
      data: { revokedAt: at.closedAt, revokeTxHash: at.txHash },
    });
    return;
  }

  const handle = await verifierHandle();
  const { kind: _kind, ...verdict } = event;
  await store.$transaction(async (tx) => {
    const { count } = await tx.verificationAttestation.createMany({
      data: [
        {
          ...verdict,
          id: at.id,
          registryContractId,
          handle,
          ledger: at.ledger,
          txHash: at.txHash,
          createdAt: at.closedAt,
        },
      ],
      skipDuplicates: true,
    });
    // Already stored, so what it replaced is already marked too.
    if (count === 0) return;
    await tx.verificationAttestation.updateMany({
      where: { ...current, id: { not: at.id } },
      data: { supersededAt: at.closedAt },
    });
  });
}

/**
 * Reads the registry's events since the cursor and stores them.
 *
 * Throws when the RPC cannot be read, leaving the cursor where it is, and when
 * the cursor has fallen out of event retention, after moving it. `runWorker`
 * keeps the failure inside this worker and records it on the heartbeat.
 */
export async function runVerificationWorker(
  server: Pick<rpc.Server, 'getLatestLedger' | 'getEvents'>,
  config: IndexerConfig,
  store: VerificationStore,
  options: { reader?: VerifierReader; maxPages?: number } = {},
): Promise<{ verificationEventsDecoded: number }> {
  const registryContractId = config.attestationRegistryId;
  if (!registryContractId) {
    logger.debug({}, 'verification.skip');
    return { verificationEventsDecoded: 0 };
  }
  const reader =
    options.reader ??
    createVerifierReader(server as rpc.Server, registryContractId, config.network);
  const cursorId = scopedId(config.network, CURSOR);
  const saveCursor = (lastLedger: number) =>
    store.indexerCursor.upsert({
      where: { id: cursorId },
      update: { lastLedger },
      create: { id: cursorId, lastLedger },
    });

  const cursor = await store.indexerCursor.findUnique({ where: { id: cursorId } });
  const { sequence: latest } = await withRetry(() => server.getLatestLedger(), {
    label: 'verification.soroban',
  });
  const windowStart = Math.max(1, latest - config.eventWindowLedgers);
  const startLedger = cursor && cursor.lastLedger > 0 ? cursor.lastLedger + 1 : windowStart;

  if (startLedger < windowStart) {
    // Past its retention the RPC answers 200 with no events, so carrying on
    // would lose these ledgers without a word.
    logger.error({ fromLedger: startLedger, toLedger: windowStart - 1 }, 'verification.gap');
    await saveCursor(windowStart - 1);
    throw new Error(
      `ledgers ${startLedger} to ${windowStart - 1} are out of event retention and were not ` +
        'read: run backfill:attestations',
    );
  }

  const maxPages = options.maxPages ?? MAX_EVENT_PAGES_PER_TICK;
  const filters: rpc.Api.EventFilter[] = [{ type: 'contract', contractIds: [registryContractId] }];
  let decoded = 0;
  let throughLedger = startLedger;
  let request: rpc.Api.GetEventsRequest = { startLedger, filters, limit: EVENTS_PAGE_LIMIT };

  for (let page = 1; ; page++) {
    const res = await withRetry(() => server.getEvents(request), { label: 'verification.events' });

    for (const e of res.events) {
      const position = { ledger: e.ledger, txHash: e.txHash };
      if (e.contractId && e.contractId.toString() !== registryContractId) {
        logger.warn(position, 'verification.foreignEvent');
        continue;
      }
      const event = decodeVerificationEvent(e.topic, e.value);
      if (!event) {
        // `initialized` and `admin_changed` land here too: nothing to store.
        logger.debug(position, 'verification.ignored');
        continue;
      }
      await applyVerificationEvent(store, registryContractId, reader, event, eventPosition(e));
      decoded++;
      logger.debug({ ...position, kind: event.kind }, 'verification.applied');
    }

    // Only a short page says there is nothing more to read.
    if (res.events.length < EVENTS_PAGE_LIMIT) {
      throughLedger = res.latestLedger;
      break;
    }
    if (page >= maxPages) {
      // A page can end inside a ledger, so the next tick reads its last one again.
      throughLedger = Math.max(startLedger - 1, res.events.at(-1)!.ledger - 1);
      if (throughLedger < startLedger) logger.warn({ startLedger, page }, 'verification.stalled');
      break;
    }
    request = { cursor: res.cursor, filters, limit: EVENTS_PAGE_LIMIT };
  }

  await saveCursor(throughLedger);
  logger.debug({ decoded, throughLedger }, 'verification.done');
  return { verificationEventsDecoded: decoded };
}
