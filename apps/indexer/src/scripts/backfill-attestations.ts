/**
 * Backfill and reconcile script for verifier attestations (#1232).
 *
 * Usage:
 *   pnpm --filter @signet/indexer backfill:attestations --from-state [--hashes-file f | --hash h ...] [--hashes-from-db]
 *   pnpm --filter @signet/indexer backfill:attestations --from-ledger <N>
 */

import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import {
  Account,
  BASE_FEE,
  Contract,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import {
  ATTESTATION_METHODS,
  ATTESTATION_VERDICTS,
  attestationVariantToDb,
  networkPassphrase,
  normalizeNetwork,
  type AttestationMethod,
  type AttestationVerdict,
} from '@signet/types';
import { loadConfig } from '../config.js';
import { connectDb, disconnectDb, prisma } from '../db.js';
import { logger } from '../logger.js';
import { createVerifierReader, type VerifierReader } from '../registry-read.js';
import { withRetry } from '../retry.js';
import { sleep } from '../stellar.js';
import {
  applyVerificationEvent,
  decodeVerificationEvent,
  eventPosition,
  type VerificationStore,
} from '../workers/verification.js';

const SIMULATION_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
/** `MAX_PAGE = 7` in packages/contracts/attestation-registry/src/lib.rs. */
const CONTRACT_MAX_PAGE = 7;
const EVENTS_PAGE_LIMIT = 200;
const DEFAULT_THROTTLE_MS = 100;

export interface VerifierRecord {
  address: string;
  handle: string;
  registeredLedger?: number | null;
  suspended?: boolean;
}

export interface AttestationRecord {
  wasmHash: string;
  verifier: string;
  handle: string;
  method: string;
  result: string;
  reason: number;
  sourceUri: string;
  sourceSha256?: string | null;
  buildImage: string;
  bundleHash?: string | null;
  ledger: number;
  txHash?: string | null;
}

export interface StoredAttestationRow extends AttestationRecord {
  id: string;
  supersededAt?: Date | null;
  revokedAt: Date | null;
}

export interface BackfillAttestationsStore {
  upsertVerifier(verifier: VerifierRecord): Promise<void>;
  findAttestationsForHash(wasmHash: string): Promise<StoredAttestationRow[]>;
  insertAttestation(row: StoredAttestationRow, createdAt: Date): Promise<void>;
  markRevoked(id: string, revokedAt: Date): Promise<void>;
  listKnownWasmHashes(): Promise<string[]>;
}

export interface BackfillAttestationsRpc {
  listVerifiers(): Promise<VerifierRecord[]>;
  listAttestations(wasmHash: string): Promise<AttestationRecord[]>;
  getOldestRetainedLedger(): Promise<number | null>;
  getEventsFromLedger(startLedger: number): Promise<rpc.Api.EventResponse[]>;
}

export interface ParsedArgs {
  mode: 'from-state' | 'from-ledger';
  fromLedger?: number;
  hashes: string[];
  hashesFile?: string;
  hashesFromDb: boolean;
}

export function parseBackfillArgs(argv: string[]): ParsedArgs {
  let mode: 'from-state' | 'from-ledger' | undefined;
  let fromLedger: number | undefined;
  const hashes: string[] = [];
  let hashesFile: string | undefined;
  let hashesFromDb = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--from-state') {
      mode = 'from-state';
    } else if (arg === '--from-ledger') {
      mode = 'from-ledger';
      const raw = argv[++i];
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`Invalid --from-ledger value: ${String(raw)}`);
      }
      fromLedger = n;
    } else if (arg === '--hash') {
      const h = argv[++i];
      if (!h) throw new Error('--hash requires a value');
      hashes.push(h.toLowerCase());
    } else if (arg === '--hashes-file') {
      hashesFile = argv[++i];
      if (!hashesFile) throw new Error('--hashes-file requires a path');
    } else if (arg === '--hashes-from-db') {
      hashesFromDb = true;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  if (!mode) {
    throw new Error('Specify either --from-state or --from-ledger <N>');
  }

  return { mode, fromLedger, hashes, hashesFile, hashesFromDb };
}

export function normalizeDbVariant<T extends AttestationMethod | AttestationVerdict>(
  value: unknown,
  known: readonly T[],
): string {
  const name = Array.isArray(value)
    ? value[0]
    : value && typeof value === 'object' && 'tag' in value
      ? (value as { tag: unknown }).tag
      : value;
  if (typeof name !== 'string') {
    throw new Error(`Unexpected attestation enum value: ${String(value)}`);
  }
  const exact = known.find((v) => v === name);
  if (exact) return attestationVariantToDb(exact);
  const alreadyDb = known.find((v) => attestationVariantToDb(v) === name);
  if (alreadyDb) return name;
  throw new Error(`Unknown attestation enum variant: ${name}`);
}

export function stateRowId(
  r: Pick<AttestationRecord, 'wasmHash' | 'verifier' | 'method' | 'ledger'>,
): string {
  return `state:${r.wasmHash}:${r.verifier}:${r.method}:${r.ledger}`;
}

function recordKey(r: Pick<AttestationRecord, 'wasmHash' | 'verifier' | 'method'>): string {
  return `${r.wasmHash}:${r.verifier}:${r.method}`;
}

export async function runFromState(deps: {
  store: BackfillAttestationsStore;
  rpc: Pick<BackfillAttestationsRpc, 'listVerifiers' | 'listAttestations'>;
  hashes: string[];
  now?: () => Date;
  delayMs?: number;
}): Promise<{
  verifiersUpserted: number;
  inserted: number;
  skippedEventSourced: number;
  revoked: number;
}> {
  const now = (deps.now ?? (() => new Date()))();
  const delayMs = deps.delayMs ?? 0;
  const verifiers = await deps.rpc.listVerifiers();
  for (const v of verifiers) {
    await deps.store.upsertVerifier(v);
  }

  let inserted = 0;
  let skippedEventSourced = 0;
  let revoked = 0;
  const uniqueHashes = [...new Set(deps.hashes.map((h) => h.toLowerCase()))];

  for (const hash of uniqueHashes) {
    const onChain = await deps.rpc.listAttestations(hash);
    const existing = await deps.store.findAttestationsForHash(hash);

    const onChainKeys = new Set<string>();
    for (const rawRec of onChain) {
      const rec: AttestationRecord = {
        ...rawRec,
        wasmHash: rawRec.wasmHash.toLowerCase(),
        method: normalizeDbVariant(rawRec.method, ATTESTATION_METHODS),
        result: normalizeDbVariant(rawRec.result, ATTESTATION_VERDICTS),
      };
      onChainKeys.add(recordKey(rec));
      const sameLedgerExisting = existing.find(
        (e) =>
          e.verifier === rec.verifier &&
          normalizeDbVariant(e.method, ATTESTATION_METHODS) === rec.method &&
          e.ledger === rec.ledger,
      );
      if (sameLedgerExisting) {
        skippedEventSourced++;
        continue;
      }
      await deps.store.insertAttestation(
        {
          ...rec,
          id: stateRowId(rec),
          txHash: null,
          revokedAt: null,
        },
        now,
      );
      inserted++;
    }

    for (const row of existing) {
      const normalizedMethod = normalizeDbVariant(row.method, ATTESTATION_METHODS);
      const isCurrent = row.revokedAt === null && (row.supersededAt ?? null) === null;
      if (
        isCurrent &&
        !onChainKeys.has(
          recordKey({ wasmHash: row.wasmHash.toLowerCase(), verifier: row.verifier, method: normalizedMethod }),
        )
      ) {
        await deps.store.markRevoked(row.id, now);
        logger.info(
          { id: row.id, wasmHash: row.wasmHash, verifier: row.verifier, method: normalizedMethod },
          'reconcile.removed',
        );
        revoked++;
      }
    }

    if (delayMs > 0) await sleep(delayMs);
  }

  return {
    verifiersUpserted: verifiers.length,
    inserted,
    skippedEventSourced,
    revoked,
  };
}

/**
 * Replays events from `fromLedger` through #1219's `decodeVerificationEvent`
 * and `applyVerificationEvent`, writing the exact same rows as the live worker.
 */
export async function runFromLedger(deps: {
  verificationStore: VerificationStore;
  registryContractId: string;
  verifierReader: VerifierReader;
  rpc: Pick<BackfillAttestationsRpc, 'getOldestRetainedLedger' | 'getEventsFromLedger'>;
  fromLedger: number;
}): Promise<{ ok: true; replayed: number } | { ok: false; exitCode: 1; error: string }> {
  const oldest = await deps.rpc.getOldestRetainedLedger();
  if (oldest !== null && deps.fromLedger < oldest) {
    return {
      ok: false,
      exitCode: 1,
      error: `Requested ledger ${deps.fromLedger} is older than RPC oldest retained ledger ${oldest}. Point INDEXER_RPC_URL at an archival provider.`,
    };
  }

  const events = await deps.rpc.getEventsFromLedger(deps.fromLedger);
  let replayed = 0;
  for (const e of events) {
    if (e.contractId && e.contractId.toString() !== deps.registryContractId) continue;
    const decoded = decodeVerificationEvent(e.topic, e.value);
    if (!decoded) continue;
    await applyVerificationEvent(
      deps.verificationStore,
      deps.registryContractId,
      deps.verifierReader,
      decoded,
      eventPosition(e),
    );
    replayed++;
  }
  return { ok: true, replayed };
}

export async function loadHashes(
  parsed: ParsedArgs,
  store: Pick<BackfillAttestationsStore, 'listKnownWasmHashes'>,
): Promise<string[]> {
  const out = new Set(parsed.hashes);
  if (parsed.hashesFile) {
    const raw = await readFile(parsed.hashesFile, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim().toLowerCase();
      if (trimmed && !trimmed.startsWith('#')) out.add(trimmed);
    }
  }
  if (parsed.hashesFromDb) {
    for (const h of await store.listKnownWasmHashes()) {
      out.add(h.toLowerCase());
    }
  }
  return [...out];
}

const hex32 = (value: unknown): string | null =>
  value instanceof Uint8Array && value.length === 32 ? Buffer.from(value).toString('hex') : null;

async function simulateContractRead(
  server: rpc.Server,
  contractId: string,
  passphrase: string,
  method: string,
  args: xdr.ScVal[],
): Promise<unknown> {
  return withRetry(
    async () => {
      const tx = new TransactionBuilder(new Account(SIMULATION_SOURCE, '0'), {
        fee: BASE_FEE,
        networkPassphrase: passphrase,
      })
        .addOperation(new Contract(contractId).call(method, ...args))
        .setTimeout(30)
        .build();
      const sim = await server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(sim)) {
        throw new Error(`simulate ${method}: ${sim.error}`);
      }
      if (rpc.Api.isSimulationRestore(sim)) {
        throw new Error(`simulate ${method}: contract state requires restore`);
      }
      if (!sim.result) throw new Error(`simulate ${method}: no result`);
      return scValToNative(sim.result.retval);
    },
    { label: `backfill.attestations.${method}` },
  );
}

/** Live Soroban RPC client for `backfill:attestations`. */
export function createRpcBackfillClient(
  server: rpc.Server,
  registryContractId: string,
  network: string,
  delayMs = DEFAULT_THROTTLE_MS,
): BackfillAttestationsRpc {
  const passphrase = networkPassphrase(normalizeNetwork(network));

  return {
    async listVerifiers() {
      const out: VerifierRecord[] = [];
      let start = 0;
      while (true) {
        const raw = (await simulateContractRead(
          server,
          registryContractId,
          passphrase,
          'list_verifiers',
          [xdr.ScVal.scvU32(start), xdr.ScVal.scvU32(CONTRACT_MAX_PAGE)],
        )) as Array<{
          verifier: string;
          handle: string;
          registered_ledger: number;
          suspended: boolean;
        }>;
        const page = Array.isArray(raw) ? raw : [];
        if (page.length === 0) break;
        for (const item of page) {
          out.push({
            address: String(item.verifier),
            handle: String(item.handle),
            registeredLedger: Number(item.registered_ledger),
            suspended: Boolean(item.suspended),
          });
        }
        if (page.length < CONTRACT_MAX_PAGE) break;
        start += page.length;
        if (delayMs > 0) await sleep(delayMs);
      }
      return out;
    },

    async listAttestations(wasmHash: string) {
      const hashHex = wasmHash.toLowerCase();
      const hashScVal = xdr.ScVal.scvBytes(Buffer.from(hashHex, 'hex'));
      const out: AttestationRecord[] = [];
      let start = 0;
      while (true) {
        const raw = (await simulateContractRead(server, registryContractId, passphrase, 'list', [
          hashScVal,
          xdr.ScVal.scvU32(start),
          xdr.ScVal.scvU32(CONTRACT_MAX_PAGE),
        ])) as Array<{
          verifier: string;
          handle: string;
          ledger: number;
          attestation: {
            wasm_hash: Uint8Array;
            method: unknown;
            result: unknown;
            reason: number;
            source_uri: string;
            source_sha256: unknown;
            build_image: string;
            bundle_hash: unknown;
          };
        }>;
        const page = Array.isArray(raw) ? raw : [];
        if (page.length === 0) break;
        for (const item of page) {
          const att = item.attestation;
          out.push({
            wasmHash: hex32(att.wasm_hash) ?? hashHex,
            verifier: String(item.verifier),
            handle: String(item.handle),
            method: normalizeDbVariant(att.method, ATTESTATION_METHODS),
            result: normalizeDbVariant(att.result, ATTESTATION_VERDICTS),
            reason: Number(att.reason),
            sourceUri: String(att.source_uri ?? ''),
            sourceSha256: hex32(att.source_sha256),
            buildImage: String(att.build_image ?? ''),
            bundleHash: hex32(att.bundle_hash),
            ledger: Number(item.ledger),
            txHash: null,
          });
        }
        if (page.length < CONTRACT_MAX_PAGE) break;
        start += page.length;
        if (delayMs > 0) await sleep(delayMs);
      }
      return out;
    },

    async getOldestRetainedLedger() {
      const health = await withRetry(() => server.getHealth(), {
        label: 'backfill.attestations.health',
      });
      return typeof health.oldestLedger === 'number' ? health.oldestLedger : null;
    },

    async getEventsFromLedger(startLedger: number) {
      const filters: rpc.Api.EventFilter[] = [
        { type: 'contract', contractIds: [registryContractId] },
      ];
      const all: rpc.Api.EventResponse[] = [];
      let request: rpc.Api.GetEventsRequest = { startLedger, filters, limit: EVENTS_PAGE_LIMIT };
      while (true) {
        const res = await withRetry(() => server.getEvents(request), {
          label: 'backfill.attestations.events',
        });
        all.push(...res.events);
        if (res.events.length < EVENTS_PAGE_LIMIT || !res.cursor) break;
        request = { cursor: res.cursor, filters, limit: EVENTS_PAGE_LIMIT };
        if (delayMs > 0) await sleep(delayMs);
      }
      return all;
    },
  };
}

/** Prisma-backed store wired to #1219's `Verifier` and `VerificationAttestation` tables. */
export function createPrismaBackfillStore(
  db: typeof prisma,
  registryContractId: string,
): BackfillAttestationsStore {
  return {
    async upsertVerifier(v) {
      await db.verifier.upsert({
        where: { registryContractId_address: { registryContractId, address: v.address } },
        update: {
          handle: v.handle,
          ...(v.suspended !== undefined ? { suspended: v.suspended } : {}),
        },
        create: {
          registryContractId,
          address: v.address,
          handle: v.handle,
          registeredLedger: v.registeredLedger ?? null,
          registeredTxHash: null,
          suspended: v.suspended ?? false,
        },
      });
    },

    async findAttestationsForHash(wasmHash) {
      const rows = await db.verificationAttestation.findMany({
        where: { registryContractId, wasmHash: wasmHash.toLowerCase() },
      });
      return rows.map((r) => ({
        id: r.id,
        wasmHash: r.wasmHash,
        verifier: r.verifier,
        handle: r.handle,
        method: r.method,
        result: r.result,
        reason: r.reason,
        sourceUri: r.sourceUri,
        sourceSha256: r.sourceSha256,
        buildImage: r.buildImage,
        bundleHash: r.bundleHash,
        ledger: r.ledger,
        txHash: r.txHash,
        supersededAt: r.supersededAt,
        revokedAt: r.revokedAt,
      }));
    },

    async insertAttestation(row, createdAt) {
      await db.$transaction(async (tx) => {
        const { count } = await tx.verificationAttestation.createMany({
          data: [
            {
              id: row.id,
              registryContractId,
              wasmHash: row.wasmHash.toLowerCase(),
              verifier: row.verifier,
              handle: row.handle,
              method: row.method,
              result: row.result,
              reason: row.reason,
              sourceUri: row.sourceUri,
              sourceSha256: row.sourceSha256 ?? null,
              buildImage: row.buildImage,
              bundleHash: row.bundleHash ?? null,
              ledger: row.ledger,
              txHash: row.txHash ?? null,
              createdAt,
            },
          ],
          skipDuplicates: true,
        });
        if (count === 0) return;
        await tx.verificationAttestation.updateMany({
          where: {
            registryContractId,
            wasmHash: row.wasmHash.toLowerCase(),
            verifier: row.verifier,
            method: row.method,
            id: { not: row.id },
            ledger: { lte: row.ledger },
            supersededAt: null,
            revokedAt: null,
          },
          data: { supersededAt: createdAt },
        });
      });
    },

    async markRevoked(id, revokedAt) {
      await db.verificationAttestation.update({
        where: { id },
        data: { revokedAt },
      });
    },

    async listKnownWasmHashes() {
      const [contracts, attestations] = await Promise.all([
        db.contract.findMany({
          where: { wasmHash: { not: null } },
          select: { wasmHash: true },
          distinct: ['wasmHash'],
        }),
        db.verificationAttestation.findMany({
          where: { registryContractId },
          select: { wasmHash: true },
          distinct: ['wasmHash'],
        }),
      ]);
      const set = new Set<string>();
      for (const c of contracts) if (c.wasmHash) set.add(c.wasmHash.toLowerCase());
      for (const a of attestations) set.add(a.wasmHash.toLowerCase());
      return [...set];
    },
  };
}

async function main(argv = process.argv.slice(2)): Promise<void> {
  const parsed = parseBackfillArgs(argv);
  const config = loadConfig();
  if (!config.attestationRegistryId) {
    throw new Error(
      'INDEXER_ATTESTATION_REGISTRY_ID (or ATTESTATION_REGISTRY_ID) must be set to backfill attestations.',
    );
  }

  const server = new rpc.Server(config.rpcUrl, {
    allowHttp: config.rpcUrl.startsWith('http://'),
  });
  const rpcClient = createRpcBackfillClient(server, config.attestationRegistryId, config.network);

  await connectDb();
  try {
    if (parsed.mode === 'from-state') {
      const store = createPrismaBackfillStore(prisma, config.attestationRegistryId);
      const hashes = await loadHashes(parsed, store);
      const summary = await runFromState({
        store,
        rpc: rpcClient,
        hashes,
        delayMs: DEFAULT_THROTTLE_MS,
      });
      logger.info(summary, 'backfill:attestations.fromState.done');
      return;
    }

    const reader = createVerifierReader(server, config.attestationRegistryId, config.network);
    const result = await runFromLedger({
      verificationStore: prisma as unknown as VerificationStore,
      registryContractId: config.attestationRegistryId,
      verifierReader: reader,
      rpc: rpcClient,
      fromLedger: parsed.fromLedger!,
    });
    if (!result.ok) {
      console.error(result.error);
      process.exitCode = result.exitCode;
      return;
    }
    logger.info({ replayed: result.replayed }, 'backfill:attestations.fromLedger.done');
  } finally {
    await disconnectDb();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((err: unknown) => {
    console.error(`[backfill:attestations] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
