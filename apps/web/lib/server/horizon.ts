/**
 * Horizon API client for fetching on-chain operations.
 *
 * Provides a best-effort fetch of `invoke_host_function` operations for a
 * bound wallet address directly from Horizon, with no database dependency.
 * Used as the fallback tier in the operation resolution chain:
 *
 *   DB (indexer) → Horizon (this module) → []
 *
 * All failures are caught and return null so callers degrade gracefully.
 * Responses are cached by Next.js fetch for 5 minutes (revalidate: 300).
 */

import type { Operation } from '../profiles.ts';
import { decodeInvokeParameters } from '@signet/visualiser';
import { cache } from 'react';
import { logger } from '../logger.ts';
import { STELLAR_NETWORK } from '../chain.ts';
import { assertNetworkUrls } from '../network-guard.ts';
import { timed } from './timing.ts';

/**
 * Horizon base URL. Prefers the explicit env var, then falls back to the
 * public testnet endpoint — matching how SOROBAN_RPC_URL is resolved in
 * directory.ts. Set HORIZON_URL (or NEXT_PUBLIC_HORIZON_URL) in production
 * to point at mainnet: https://horizon.stellar.org
 *
 * Exported for the contract-attribution fallback, which fetches a
 * transaction's result meta from the same endpoint this module pages.
 */
export const HORIZON_URL =
  process.env.HORIZON_URL ??
  process.env.NEXT_PUBLIC_HORIZON_URL ??
  'https://horizon-testnet.stellar.org';

// Fail fast if the network and Horizon endpoint disagree (e.g. network flipped
// to mainnet but HORIZON_URL left at its testnet default).
assertNetworkUrls(STELLAR_NETWORK, [{ label: 'HORIZON_URL', url: HORIZON_URL }]);

/** Maximum operations to retrieve per wallet (2 pages × 200). */
const MAX_RECORDS = 400;
/**
 * The cap, exported so callers can name the exact number in the UI. A record
 * that stops at this many operations is partial, and every surface that shows
 * it has to say so — see `HorizonOperationsResult.truncated`.
 */
export const HORIZON_MAX_RECORDS = MAX_RECORDS;
/** Records per Horizon page (max allowed by Horizon is 200). */
const PAGE_LIMIT = 200;
/** Cache TTL in seconds — 5 minutes balances freshness vs. Horizon rate limits. */
const CACHE_TTL = 300;

/**
 * Minimal shape of a Horizon `invoke_host_function` operation record.
 * Only the fields we map into our `Operation` type are typed here.
 */
interface HorizonOperationRecord {
  id: string;
  type: string;
  type_i: number;
  function?: string;
  parameters?: Array<{ type?: string; value?: string }>;
  source_account?: string;
  created_at: string;
  transaction_hash?: string;
  transaction_successful?: boolean;
  asset_balance_changes?: Array<{
    asset_type: string;
    asset_code?: string;
    type: string;
    from?: string;
    to?: string;
    amount?: string;
  }>;
}

interface HorizonOperationsPage {
  _embedded: {
    records: HorizonOperationRecord[];
  };
  _links: {
    next?: { href: string };
  };
}

/**
 * Map a raw Horizon operation record to our `Operation` shape.
 * Decodes function name and contract address using `decodeInvokeParameters`
 * from the Horizon record parameters.
 */
function mapRecord(record: HorizonOperationRecord): Operation {
  const decoded = decodeInvokeParameters(record.parameters);
  return {
    id: record.id,
    type: record.type,
    function: record.function,
    decoded_function: decoded.fn ?? undefined,
    contract: decoded.contract ?? undefined,
    source_account: record.source_account,
    created_at: record.created_at,
    transaction_hash: record.transaction_hash,
    transaction_successful: record.transaction_successful,
    asset_balance_changes: record.asset_balance_changes,
  };
}

/**
 * The outcome of a Horizon fetch: the operations, plus whether the walk was
 * cut short by `MAX_RECORDS`.
 *
 * `truncated` is the honest half of the result. Horizon paging is capped as a
 * politeness measure, so an account busier than the cap yields a partial
 * history — and a partial history presented as a complete one is a lie about
 * the developer's record. Callers must carry this flag through to whatever
 * they render.
 */
export interface HorizonOperationsResult {
  /** The `invoke_host_function` operations retrieved, newest first. */
  operations: Operation[];
  /** True when the cap stopped the walk while Horizon still had more records. */
  truncated: boolean;
  /** Raw-operation cap that produced the truncation. */
  cap: number;
}

/**
 * Fetch `invoke_host_function` operations for a Stellar account from Horizon.
 *
 * Returns a `HorizonOperationsResult` on success, or null on any failure
 * (network error, non-200 status, malformed JSON, invalid account). The caller
 * is expected to degrade gracefully when null is returned.
 *
 * @param wallet - The Stellar account ID (G…) to query.
 */
export const fetchHorizonOperations = cache((wallet: string) =>
  timed('horizon.paging', () => pageHorizonOperations(wallet)),
);

async function pageHorizonOperations(wallet: string): Promise<HorizonOperationsResult | null> {
  // Basic sanity-check: Stellar account IDs start with G and are 56 chars.
  if (!wallet || !/^G[A-Z0-9]{55}$/.test(wallet)) return null;

  const base = HORIZON_URL.replace(/\/$/, '');
  const firstPageUrl = `${base}/accounts/${encodeURIComponent(wallet)}/operations?limit=${PAGE_LIMIT}&order=desc&include_failed=false`;

  try {
    const allRecords: HorizonOperationRecord[] = [];
    let nextUrl: string | null = firstPageUrl;
    let pages = 0;
    let truncated = false;
    const maxPages = Math.ceil(MAX_RECORDS / PAGE_LIMIT);

    while (nextUrl && pages < maxPages) {
      const res = await fetch(nextUrl, {
        headers: { Accept: 'application/json' },
        // Next.js-specific: cache the response for CACHE_TTL seconds so
        // repeated SSR renders on the same server don't hammer Horizon.
        next: { revalidate: CACHE_TTL },
      });

      if (res.status === 404) {
        // Account not found on this network (e.g. unfunded testnet address).
        logger.info({ wallet, url: nextUrl }, 'horizon: account not found');
        return null;
      }

      if (!res.ok) {
        logger.warn({ wallet, status: res.status, url: nextUrl }, 'horizon: non-200 response');
        return null;
      }

      const page = (await res.json()) as HorizonOperationsPage;
      const records = page._embedded?.records ?? [];
      allRecords.push(...records);

      // A short page means Horizon has nothing left — the record is complete.
      if (records.length < PAGE_LIMIT) break;
      nextUrl = page._links?.next?.href ?? null;
      pages++;
      // The page was full and Horizon offered another one, but we have spent
      // our page budget: there is more history than we are returning.
      if (nextUrl && pages >= maxPages) truncated = true;
    }

    // Filter to only Soroban smart-contract invocations.
    const invocations = allRecords.filter((r) => r.type === 'invoke_host_function');

    logger.info(
      { wallet, total: allRecords.length, invocations: invocations.length, truncated },
      'horizon: fetched operations',
    );

    return { operations: invocations.map(mapRecord), truncated, cap: MAX_RECORDS };
  } catch (err) {
    logger.error(
      { wallet, err: String(err) },
      'horizon: unexpected error fetching operations',
    );
    return null;
  }
}
