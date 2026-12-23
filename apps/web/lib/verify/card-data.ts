/**
 * The data behind the `/verify/{address}` card and metadata (#1171).
 *
 * Crawlers fetch a shared card often, so answers are kept in memory for a
 * minute (at most `MAX_ENTRIES` addresses) and the loader gets a shorter
 * timeout than the page. Any failure is `unavailable`, which draws the
 * generic card.
 *
 * A contract ID needs the provenance loader (#1162) to find its wasm hash
 * and deployer, so it is `unavailable` until that lands, as on the page.
 */

import { getVerification, type VerifyResult } from '../verification/verify.ts';
import type { CardInput } from './card-text.ts';

const TTL_MS = 60_000;
const MAX_ENTRIES = 500;
const TIMEOUT_MS = 2_000;
const WASM_HASH_RE = /^[0-9a-fA-F]{64}$/;

type Load = (wasmHash: string) => Promise<VerifyResult>;

const cache = new Map<string, { at: number; input: Promise<CardInput> }>();

/** Turns a loader answer into card input, the way the page reads it. */
export function cardInputFromResult(result: VerifyResult): CardInput {
  if (!result.ok || !result.data.registry) return { kind: 'unavailable' };
  return {
    kind: 'loaded',
    wasmHash: result.data.wasmHash,
    attestations: result.data.attestations.map((a) => ({
      signed: a.signed,
      method: a.method,
      result: a.result,
      sourceRepo: a.sourceRepo,
      verifierAddress: a.verifier.address,
    })),
    deployerHandle: null,
  };
}

async function load(wasmHash: string, loadVerification: Load): Promise<CardInput> {
  try {
    return cardInputFromResult(await loadVerification(wasmHash));
  } catch {
    return { kind: 'unavailable' };
  }
}

export function loadCardInput(
  address: string,
  deps: { loadVerification?: Load; now?: () => number } = {},
): Promise<CardInput> {
  if (!WASM_HASH_RE.test(address)) return Promise.resolve({ kind: 'unavailable' });
  const key = address.toLowerCase();
  const now = (deps.now ?? Date.now)();
  const hit = cache.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.input;

  const input = load(
    key,
    deps.loadVerification ?? ((h) => getVerification(h, { timeoutMs: TIMEOUT_MS })),
  );
  cache.delete(key);
  cache.set(key, { at: now, input });
  // Map keeps insertion order, so the first key is the oldest.
  while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
  return input;
}

/** For tests. */
export function clearCardCache(): void {
  cache.clear();
}
