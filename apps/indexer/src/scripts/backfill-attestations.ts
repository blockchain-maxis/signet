/**
 * Backfill and reconcile script for verifier attestations (#1232).
 *
 * DRAFT NOTE: Wiring to the concrete `VerificationAttestation` / `Verifier`
 * Prisma models and the #1219 event decoder / #1126 registry client will be
 * finalized once #1219 and #1126 merge.
 *
 * Usage:
 *   pnpm --filter @signet/indexer backfill:attestations --from-state [--hashes-file f | --hash h ...] [--hashes-from-db]
 *   pnpm --filter @signet/indexer backfill:attestations --from-ledger <N>
 */

import { readFile } from 'node:fs/promises';
import { logger } from '../logger.js';

export interface VerifierRecord {
  address: string;
  handle?: string | null;
  name?: string | null;
  url?: string | null;
  active?: boolean;
}

export interface AttestationRecord {
  wasmHash: string;
  verifier: string;
  method: string;
  verdict: string;
  reason: number;
  sourceUri: string;
  sourceSha256?: string | null;
  bundleHash?: string | null;
  ledger: number;
  txHash?: string | null;
}

export interface StoredAttestationRow extends AttestationRecord {
  id: string;
  revokedAt: Date | null;
}

export interface BackfillAttestationsStore {
  upsertVerifier(verifier: VerifierRecord): Promise<void>;
  findAttestationsForHash(wasmHash: string): Promise<StoredAttestationRow[]>;
  insertAttestation(row: StoredAttestationRow): Promise<void>;
  markRevoked(id: string, revokedAt: Date): Promise<void>;
  listKnownWasmHashes(): Promise<string[]>;
}

export interface BackfillAttestationsRpc {
  listVerifiers(): Promise<VerifierRecord[]>;
  listAttestations(wasmHash: string): Promise<AttestationRecord[]>;
  getOldestRetainedLedger(): Promise<number | null>;
  replayEventsFromLedger(
    startLedger: number,
  ): Promise<AttestationRecord[]>;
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

export function stateRowId(r: Pick<AttestationRecord, 'wasmHash' | 'verifier' | 'method' | 'ledger'>): string {
  return `state:${r.wasmHash}:${r.verifier}:${r.method}:${r.ledger}`;
}

function recordKey(r: Pick<AttestationRecord, 'wasmHash' | 'verifier' | 'method'>): string {
  return `${r.wasmHash}:${r.verifier}:${r.method}`;
}

export async function runFromState(deps: {
  store: BackfillAttestationsStore;
  rpc: BackfillAttestationsRpc;
  hashes: string[];
  now?: () => Date;
}): Promise<{ verifiersUpserted: number; inserted: number; skippedEventSourced: number; revoked: number }> {
  const now = (deps.now ?? (() => new Date()))();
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
    for (const rec of onChain) {
      onChainKeys.add(recordKey(rec));
      const sameLedgerExisting = existing.find(
        (e) =>
          e.verifier === rec.verifier &&
          e.method === rec.method &&
          e.ledger === rec.ledger,
      );
      if (sameLedgerExisting) {
        skippedEventSourced++;
        continue;
      }
      await deps.store.insertAttestation({
        ...rec,
        id: stateRowId(rec),
        txHash: null,
        revokedAt: null,
      });
      inserted++;
    }

    for (const row of existing) {
      if (row.revokedAt === null && !onChainKeys.has(recordKey(row))) {
        await deps.store.markRevoked(row.id, now);
        logger.info(
          { id: row.id, wasmHash: row.wasmHash, verifier: row.verifier, method: row.method },
          'reconcile.removed',
        );
        revoked++;
      }
    }
  }

  return {
    verifiersUpserted: verifiers.length,
    inserted,
    skippedEventSourced,
    revoked,
  };
}

export async function runFromLedger(deps: {
  store: BackfillAttestationsStore;
  rpc: BackfillAttestationsRpc;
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

  const events = await deps.rpc.replayEventsFromLedger(deps.fromLedger);
  for (const rec of events) {
    const id = rec.txHash
      ? `tx:${rec.txHash}:${rec.verifier}:${rec.method}`
      : stateRowId(rec);
    await deps.store.insertAttestation({ ...rec, id, revokedAt: null });
  }
  return { ok: true, replayed: events.length };
}

export async function loadHashes(
  parsed: ParsedArgs,
  store: BackfillAttestationsStore,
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
