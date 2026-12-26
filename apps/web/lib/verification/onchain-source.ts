/**
 * The signed attestation source (#1175): the registry's `get`, read by
 * simulation through the generated client (#1128).
 *
 * - A record that does not decode strictly is dropped and logged once. It never
 *   reaches a response.
 * - `tx` and the signing time come from the `attested` events: the ones the
 *   indexer stored, when there is a database (#1220), then the RPC's, which a
 *   public one keeps only for a while. In neither, both are null.
 * - A hit is remembered for 60 s, an empty answer for 15 s, a failure never.
 */

import { Buffer } from 'buffer';
import { Client } from '@signet/attestation-registry-client';
import { normalizeNetwork, networkPassphrase } from '@signet/types';
import { nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';

import { resolveHandleDetailed, type HandleResolution } from '../server/registry-read.ts';
import type { AttestationSource, SourceRecord } from './source.ts';

const HIT_TTL_MS = 60_000;
const EMPTY_TTL_MS = 15_000;
const VERIFIERS_TTL_MS = 5 * 60_000;
const MAX_ENTRIES = 500;
/** The registry's `MAX_PAGE`. */
const VERIFIER_PAGE = 7;
const MAX_VERIFIER_PAGES = 29;
const MAX_EVENT_PAGES = 15;
const EVENTS_TIMEOUT_MS = 2_000;

const METHODS = ['Sep58Rebuild', 'Sep55Attestation', 'OutOfBand', 'UpgradeCheck'] as const;
const RESULTS = ['Verified', 'Mismatch', 'Unreproducible', 'Error', 'Passed', 'Failed'] as const;

export interface AttestedEvent {
  verifier: string;
  method: string;
  ledger: number;
  txHash: string;
  closedAt: string;
}

/** The registry reads this source needs. Tests pass a fake. */
export interface RegistryReader {
  /** Throws when the read fails, including when an entry needs a restore. */
  get(wasmHash: string): Promise<unknown[]>;
  listVerifiers(start: number, limit: number): Promise<{ verifier: string; handle: string }[]>;
  attestedEvents(wasmHash: string): Promise<AttestedEvent[]>;
}

export interface OnChainSourceConfig {
  contractId: string;
  network: 'testnet' | 'mainnet';
  rpcUrl: string;
}

export interface OnChainSourceDeps {
  reader?: RegistryReader;
  resolveHandle?: (handle: string) => Promise<HandleResolution>;
  /** The events the indexer stored for a hash. */
  indexedEvents?: (wasmHash: string) => Promise<AttestedEvent[]>;
  now?: () => number;
  log?: (message: string) => void;
}

export interface OnChainSource extends AttestationSource {
  /** Every registered verifier: what was asked, whether or not it has signed. */
  verifiers(): Promise<{ address: string; handle: string }[]>;
  /** For tests. */
  invalidateAttestationCache(wasmHash: string): void;
}

/** The registry the web app reads, or null when none is configured. */
export function onChainConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): OnChainSourceConfig | null {
  const contractId = env.ATTESTATION_REGISTRY_ID || env.NEXT_PUBLIC_ATTESTATION_REGISTRY_ID || '';
  if (!contractId) return null;
  const network = normalizeNetwork(
    env.STELLAR_NETWORK ?? env.NEXT_PUBLIC_STELLAR_NETWORK ?? 'testnet',
  );
  return {
    contractId,
    network: network === 'mainnet' ? 'mainnet' : 'testnet',
    rpcUrl:
      env.SOROBAN_RPC_URL ??
      env.NEXT_PUBLIC_SOROBAN_RPC_URL ??
      'https://soroban-testnet.stellar.org',
  };
}

function sdkReader(config: OnChainSourceConfig): RegistryReader {
  const allowHttp = config.rpcUrl.startsWith('http://');
  const client = new Client({
    contractId: config.contractId,
    networkPassphrase: networkPassphrase(config.network),
    rpcUrl: config.rpcUrl,
    allowHttp,
  });
  const server = new rpc.Server(config.rpcUrl, { allowHttp });

  return {
    async get(wasmHash) {
      const tx = await client.get({ wasm_hash: Buffer.from(wasmHash, 'hex') });
      // An archived entry is unreadable, not absent.
      if (tx.simulation && rpc.Api.isSimulationRestore(tx.simulation)) {
        throw new Error('A registry entry is archived');
      }
      return tx.result;
    },
    async listVerifiers(start, limit) {
      const tx = await client.list_verifiers({ start, limit });
      return tx.result.unwrap();
    },
    async attestedEvents(wasmHash) {
      const filters: rpc.Api.EventFilter[] = [
        {
          type: 'contract',
          contractIds: [config.contractId],
          topics: [
            [
              nativeToScVal('attested', { type: 'symbol' }).toXDR('base64'),
              xdr.ScVal.scvBytes(Buffer.from(wasmHash, 'hex')).toXDR('base64'),
              '*',
            ],
          ],
        },
      ];
      const { oldestLedger } = await server.getHealth();
      const found: AttestedEvent[] = [];
      let cursor: string | undefined;
      // The RPC scans a bounded ledger range per page, so follow the cursor.
      for (let page = 0; page < MAX_EVENT_PAGES; page++) {
        const response = await server.getEvents(
          cursor ? { filters, cursor } : { filters, startLedger: oldestLedger + 1 },
        );
        for (const event of response.events) {
          const data = scValToNative(event.value) as { method?: unknown };
          found.push({
            verifier: String(scValToNative(event.topic[2]!)),
            method: Array.isArray(data.method) ? String(data.method[0]) : '',
            ledger: event.ledger,
            txHash: event.txHash,
            closedAt: event.ledgerClosedAt,
          });
        }
        if (!response.cursor || response.cursor === cursor) break;
        cursor = response.cursor;
      }
      return found;
    },
  };
}

interface DecodedRecord {
  verifier: string;
  handle: string;
  ledger: number;
  method: SourceRecord['method'];
  result: SourceRecord['result'];
  reasonCode: number;
  sourceUri: string;
  sourceSha256: string | null;
  buildImage: string | null;
  bundleHash: string | null;
}

const hex = (value: unknown): string | null =>
  value instanceof Uint8Array ? Buffer.from(value).toString('hex') : null;

/** A record as the contract promises it, or null. */
export function decodeRecord(raw: unknown, wasmHash: string): DecodedRecord | null {
  const record = raw as Record<string, any> | null;
  const att = record?.attestation;
  if (!att || typeof record.verifier !== 'string' || typeof record.handle !== 'string') {
    return null;
  }
  const method = METHODS.find((m) => m === att.method?.tag);
  const result = RESULTS.find((r) => r === att.result?.tag);
  const reasonCode = Number(att.reason);
  if (!method || !result || !Number.isInteger(reasonCode) || reasonCode < 0) return null;
  if (hex(att.wasm_hash) !== wasmHash || hex(att.wasm_hash)?.length !== 64) return null;
  if ((reasonCode === 0) !== (result === 'Verified' || result === 'Passed')) return null;
  return {
    verifier: record.verifier,
    handle: record.handle,
    ledger: Number(record.ledger),
    method,
    result,
    reasonCode,
    sourceUri: String(att.source_uri ?? ''),
    sourceSha256: hex(att.source_sha256),
    buildImage: att.build_image || null,
    bundleHash: hex(att.bundle_hash),
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise.catch(() => fallback), late]).finally(() => clearTimeout(timer));
}

/** The event of this very write: same signer, method and ledger, the last if several. */
function eventOf(events: AttestedEvent[], record: DecodedRecord): AttestedEvent | undefined {
  return events
    .filter(
      (e) =>
        e.verifier === record.verifier && e.method === record.method && e.ledger === record.ledger,
    )
    .at(-1);
}

export function createOnChainSource(
  config: OnChainSourceConfig,
  deps: OnChainSourceDeps = {},
): OnChainSource {
  let reader = deps.reader;
  const read = () => (reader ??= sdkReader(config));
  const resolveHandle = deps.resolveHandle ?? ((h: string) => resolveHandleDetailed(h));
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((message: string) => console.warn(message));

  const cache = new Map<string, { until: number; records: SourceRecord[] }>();
  const pending = new Map<string, Promise<SourceRecord[]>>();
  const logged = new Set<string>();
  let verifierList: {
    until: number;
    value: Promise<{ address: string; handle: string }[]>;
  } | null = null;

  /** True or false when the identity registry answered; undefined when it did not. */
  async function handleBound(handle: string, address: string): Promise<boolean | undefined> {
    const answer = await resolveHandle(handle);
    if (answer.status === 'bound') return answer.wallet === address;
    return answer.status === 'unbound' ? false : undefined;
  }

  async function load(wasmHash: string): Promise<SourceRecord[]> {
    const raw = await read().get(wasmHash);
    const decoded = raw.flatMap((item) => {
      const record = decodeRecord(item, wasmHash);
      if (record) return [record];
      if (!logged.has(wasmHash)) {
        if (logged.size >= MAX_ENTRIES) logged.clear();
        logged.add(wasmHash);
        log(`attestation.record_dropped wasm=${wasmHash}`);
      }
      return [];
    });
    if (decoded.length === 0) return [];

    const { indexedEvents } = deps;
    const indexed = indexedEvents
      ? await withTimeout(indexedEvents(wasmHash), EVENTS_TIMEOUT_MS, [])
      : [];
    // Only a record the indexer has not caught up on is worth asking the RPC for.
    const events = decoded.every((record) => eventOf(indexed, record))
      ? indexed
      : [
          ...(await withTimeout(read().attestedEvents(wasmHash), EVENTS_TIMEOUT_MS, [])),
          ...indexed,
        ];
    const bound = new Map<string, Promise<boolean | undefined>>();

    return Promise.all(
      decoded.map(async (record): Promise<SourceRecord> => {
        const key = `${record.verifier}|${record.handle}`;
        if (!bound.has(key)) bound.set(key, handleBound(record.handle, record.verifier));
        const isBound = await bound.get(key)!;
        const event = eventOf(events, record);
        return {
          verifier: {
            name: record.handle,
            url: null,
            handle: record.handle,
            address: record.verifier,
            ...(isBound === false && { handleBound: false }),
          },
          signed: true,
          method: record.method,
          result: record.result,
          reasonCode: record.reasonCode,
          sourceUri: record.sourceUri,
          sourceSha256: record.sourceSha256,
          buildImage: record.buildImage,
          bundleHash: record.bundleHash,
          rebuiltHash: null,
          processedAt: event?.closedAt ?? '',
          ledger: record.ledger,
          tx: event?.txHash ?? null,
        };
      }),
    );
  }

  return {
    id: 'onchain',
    kind: 'onchain',
    name: 'Signet attestation registry',
    registry: { contractId: config.contractId, network: config.network },

    forWasm(wasmHash) {
      const hit = cache.get(wasmHash);
      if (hit && now() < hit.until) return Promise.resolve(hit.records);
      let loading = pending.get(wasmHash);
      if (!loading) {
        loading = load(wasmHash)
          .then((records) => {
            cache.delete(wasmHash);
            cache.set(wasmHash, {
              until: now() + (records.length ? HIT_TTL_MS : EMPTY_TTL_MS),
              records,
            });
            while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
            return records;
          })
          .finally(() => pending.delete(wasmHash));
        pending.set(wasmHash, loading);
      }
      return loading;
    },

    verifiers() {
      if (verifierList && now() < verifierList.until) return verifierList.value;
      const value = (async () => {
        const all: { address: string; handle: string }[] = [];
        for (let page = 0; page < MAX_VERIFIER_PAGES; page++) {
          const batch = await read().listVerifiers(page * VERIFIER_PAGE, VERIFIER_PAGE);
          all.push(...batch.map((v) => ({ address: v.verifier, handle: v.handle })));
          if (batch.length < VERIFIER_PAGE) break;
        }
        return all;
      })();
      verifierList = { until: now() + VERIFIERS_TTL_MS, value };
      // A failure is never remembered.
      value.catch(() => {
        verifierList = null;
      });
      return value;
    },

    invalidateAttestationCache(wasmHash) {
      cache.delete(wasmHash);
    },
  };
}
