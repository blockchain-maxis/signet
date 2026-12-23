import { cache } from 'react';
import { isValidHandle } from '@signet/types';
import {
  ALLOW_HTTP,
  NETWORK_PASSPHRASE,
  REGISTRY_CONTRACT_ID,
  SOROBAN_RPC_URL,
  isRegistryConfigured,
} from './chain.ts';
import { timed } from './server/timing.ts';

/**
 * Single source of truth for profile data. Only real data is ever served.
 *
 * `getProfile` resolves a handle through two layers, in order:
 *
 *   1. database — indexer-synced bindings, when a `DATABASE_URL` is configured
 *   2. chain    — a live `resolve(handle)` read against the Identity Registry
 *                 over Soroban RPC, when the contract is configured
 *
 * The chain layer is what lets a handle claimed on-chain render at
 * `/p/{handle}` before (or without) the indexer syncing it into Postgres.
 * Each layer degrades to the next rather than throwing: no database, no
 * configured registry, or an unreachable RPC all fall through. With neither
 * layer available there is nothing to show, so every lookup misses and
 * `/p/{handle}` renders its not-found page — there is no fallback data.
 */

/**
 * Which layer answered a lookup. Carried on the profile so the UI can label
 * provenance honestly: an indexed record and a live on-chain binding carry
 * different amounts of off-chain detail.
 */
export type ProfileSource = 'database' | 'chain';

export type Profile = {
  name: string;
  wallet: string;
  bio: string;
  joined: string;
  source: ProfileSource;
  archived?: boolean;
};

export type Operation = {
  id: string;
  type: string;
  function?: string;
  decoded_function?: string;
  contract?: string;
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
};

// Handle rules live in @signet/types, mirrored from the on-chain registry.
// Re-exported here so existing callers keep importing it from this module.
export { isValidHandle };

/**
 * A handle lookup, and whether every layer it asked gave an answer.
 *
 * `answered` is what lets the profile route remember a result across requests
 * (#1119, `./profile-cache.ts`): a binding the database or the registry
 * returned, or the registry saying "unbound", is an answer. A lookup that fell
 * through an unavailable layer is not: the database threw, the RPC was
 * unreachable or returned an error, or the registry is not configured. Its
 * result is still served, but it must not be remembered, or an outage would
 * outlive its cause.
 */
export interface ProfileResolution {
  profile: Profile | null;
  answered: boolean;
}

/**
 * Resolve a handle's profile with an optional injected database seam, so the
 * released-handle rule is testable without Postgres.
 */
export async function resolveProfileWithDeps(
  handle: string,
  deps: ProfileDeps = {},
): Promise<ProfileResolution> {
  if (!isValidHandle(handle)) return { profile: null, answered: true };
  // Prefer the database (indexer-synced bindings, plus the off-chain display
  // fields the other layers can't supply) when one is configured. No DB, or no
  // live profile in it, falls through to the chain layer for a released handle.
  const fromDb = await timed('handle.db', () => lookupDbProfile(handle, deps.db));
  if (fromDb.profile) return fromDb;
  // A handle can be bound on-chain long before the indexer syncs it into the
  // database — or with no database at all. Ask the registry directly so it
  // renders instead of 404ing.
  const fromChain = await timed('handle.chain', () => lookupChainProfile(handle));
  // A chain answer reached because the database failed lacks the display
  // fields the database would have supplied, so it is not an answer either.
  return { profile: fromChain.profile, answered: fromDb.answered && fromChain.answered };
}

/** `resolveProfileWithDeps` without the provenance: the profile, or null. */
export async function getProfileWithDeps(
  handle: string,
  deps: ProfileDeps = {},
): Promise<Profile | null> {
  return (await resolveProfileWithDeps(handle, deps)).profile;
}

/**
 * Resolve a handle's profile, deduplicated across a single request. Cached on
 * the handle alone: the deps seam lives on `getProfileWithDeps`, so a per-call
 * deps object can never split the cache key.
 */
export const getProfile = cache((handle: string) => getProfileWithDeps(handle));

/** Which layer answered an operations lookup; `none` when nothing did. */
export type OperationsSource = 'database' | 'horizon' | 'none';

/**
 * An operations lookup together with how complete it is.
 *
 * Both the database and the Horizon layers read a bounded window rather than a
 * developer's whole history: the indexer query takes the newest
 * `DB_OPERATIONS_PER_WALLET` rows per wallet, and Horizon paging stops at its
 * own cap. Whichever answered, a viewer has to be able to tell "did 400 things"
 * apart from "did 40,000 things, we showed 400" — so the cap travels with the
 * data and every surface that renders the list renders the caveat too.
 */
export interface OperationsResult {
  /** The operations retrieved, newest first. */
  operations: Operation[];
  /** Which layer answered. */
  source: OperationsSource;
  /** True when a cap cut the record short — the list is a partial history. */
  truncated: boolean;
  /** The cap that produced the truncation, or null when nothing was capped. */
  cap: number | null;
}

/**
 * Render a count that may be a floor rather than a total. A truncated record
 * only supports "at least N", never "N".
 */
export function formatCount(value: number, truncated: boolean): string {
  return truncated ? `${value}+` : String(value);
}

export interface OperationsDeps {
  profile?: Profile | null;
  getProfile?: (handle: string) => Promise<Profile | null>;
  fetchHorizonOperations?: (wallet: string) => Promise<{
    operations: Operation[];
    truncated: boolean;
    cap: number;
  } | null>;
  safeDbOperationsResult?: (handle: string) => Promise<Omit<OperationsResult, 'source'> | null>;
}

/**
 * A profile is live only while the chain still binds it. The attestation
 * worker writes one `Wallet` row with `source: 'onchain'` and `isPrimary: true`
 * on `claimed`/`transferred`, and deletes that row on `released`/`revoked` —
 * but it never deletes the `Profile` row. Left behind are the handle, bio,
 * display name and any CLI-linked deploy wallets, which would keep rendering
 * (and keep attributing contracts) after a release or an impersonation
 * revocation.
 *
 * Every database read of a profile is filtered on this fragment, so a handle
 * with no on-chain primary falls through to the chain layer, which answers
 * from `resolve` and 404s when the registry no longer binds it. Keeping it in
 * one place is what stops the rule drifting between the profile, sitemap,
 * operations, stats and attribution reads.
 */
const LIVE_PROFILE_FILTER = { wallets: { some: { isPrimary: true, source: 'onchain' } } };

/** The shared Prisma `where` fragment for a live profile at `handle`. */
export function liveProfileWhere(handle: string) {
  return { handle: handle.toLowerCase(), ...LIVE_PROFILE_FILTER };
}

/**
 * The database seam behind the profile reads. Every method applies
 * `liveProfileWhere`; the default implementation is Prisma, gated on
 * `DATABASE_URL`, and each method degrades to null/[] rather than throwing.
 * Tests inject a stub, so the released-handle rule is covered without
 * Postgres.
 */
export interface ProfilesDb {
  /**
   * The live profile at `handle`, or null when the database has none or none
   * is configured. The one method that throws on a failed query, so a caller
   * can tell an outage from "no row"; `safeDbProfile` turns that into null.
   */
  findProfile: (handle: string) => Promise<Profile | null>;
  /** Every handle in the database whose profile is live. */
  listHandles: () => Promise<string[]>;
  /** The newest DB_OPERATIONS_PER_WALLET rows per wallet, with truncation. */
  findOperations: (handle: string) => Promise<Omit<OperationsResult, 'source'> | null>;
  /** A page of operations, with the real total backing the handle. */
  findPagedOperations: (
    handle: string,
    pagination: PagedOperationsPagination,
    limit?: number,
  ) => Promise<(PagedOperations & { hasMore?: boolean }) | null>;
  /** The retention-scoped aggregate, or null when the handle has no live profile. */
  findStats: (handle: string) => Promise<ProfileStats | null>;
}

/** The Prisma-backed reads; the function declarations are hoisted below. */
const defaultProfilesDb: ProfilesDb = {
  findProfile: dbFindProfile,
  listHandles: dbListHandles,
  findOperations: dbFindOperations,
  findPagedOperations: dbFindPagedOperations,
  findStats: dbFindStats,
};

export interface ProfileDeps {
  /** Database seam. Defaults to the Prisma-backed reads, gated on `DATABASE_URL`. */
  db?: ProfilesDb;
}

/**
 * Resolve a handle's operations along with their completeness, with optional injected seams.
 */
export async function getOperationsResultWithDeps(
  handle: string,
  deps: OperationsDeps = {},
): Promise<OperationsResult> {
  const empty: OperationsResult = { operations: [], source: 'none', truncated: false, cap: null };
  if (!isValidHandle(handle)) return empty;

  // 1. Prefer indexer-populated DB rows (fastest, richest data including decoded_function).
  const dbFn = deps.safeDbOperationsResult ?? safeDbOperationsResult;
  const fromDb = await dbFn(handle);
  if (fromDb && fromDb.operations.length > 0) return { ...fromDb, source: 'database' };

  // 2. Horizon fallback: fetch invoke_host_function ops for the bound wallet directly
  //    from the Horizon API. This makes claimed handles work without a database.
  //    We need the profile to resolve the wallet address, but only if the DB didn't
  //    already return an empty array because the profile genuinely has no ops yet.
  if (fromDb === null) {
    // DB is unavailable (no DATABASE_URL or connection failed) — try Horizon.
    const profile =
      deps.profile !== undefined
        ? deps.profile
        : await (deps.getProfile ?? getProfile)(handle);
    if (profile?.wallet) {
      let fetchHorizon = deps.fetchHorizonOperations;
      if (!fetchHorizon) {
        const { fetchHorizonOperations: imported } = await import('./server/horizon.ts');
        fetchHorizon = imported;
      }
      const fromHorizon = await fetchHorizon(profile.wallet);
      if (fromHorizon && fromHorizon.operations.length > 0) {
        return {
          operations: fromHorizon.operations,
          source: 'horizon',
          truncated: fromHorizon.truncated,
          cap: fromHorizon.truncated ? fromHorizon.cap : null,
        };
      }
    }
  }

  return empty;
}

/**
 * Resolve a handle's operations along with their completeness. Prefer this over
 * `getOperations` on any surface that shows the result to a person.
 */
export async function getOperationsResult(handle: string): Promise<OperationsResult> {
  return getOperationsResultWithDeps(handle);
}

/**
 * Operations for a handle, without completeness metadata. Kept for callers that
 * only aggregate (e.g. `computeStats`); anything that renders a list or a count
 * to a viewer should use `getOperationsResult` so it can disclose truncation.
 */
export async function getOperations(handle: string): Promise<Operation[]> {
  return (await getOperationsResult(handle)).operations;
}

export interface ProfileStats {
  invocations: number;
  uniqueFunctions: number;
  /**
   * @deprecated No longer shown anywhere: a score Signet cannot explain or
   * defend (#1120). Removing the field is a follow-up.
   */
  reputation: number;
}

/**
 * Stats plus completeness metadata. `exact` means the numbers exactly cover
 * the scope represented by this result. When `retentionWindowDays` is
 * non-null, that scope is the retained operation window rather than lifetime
 * history.
 */
export interface ProfileStatsResult extends ProfileStats {
  exact: boolean;
  retentionWindowDays: number | null;
}

const DEFAULT_OPERATIONS_RETENTION_DAYS = 90;

/**
 * The Operation retention window the indexer uses. The web process reads the
 * same setting only so it can label profile statistics honestly; when the
 * setting is absent both services use the 90-day default.
 */
export function getOperationsRetentionDays(): number {
  const configured = process.env.INDEXER_OPERATIONS_RETENTION_DAYS;
  if (configured === undefined) return DEFAULT_OPERATIONS_RETENTION_DAYS;

  const days = Number(configured);
  return Number.isFinite(days) && days >= 0 ? days : DEFAULT_OPERATIONS_RETENTION_DAYS;
}

/** Human-readable label for a retention-scoped aggregate. */
export function formatStatsWindow(retentionWindowDays: number | null): string | null {
  if (retentionWindowDays === null) return null;
  return `last ${retentionWindowDays} ${retentionWindowDays === 1 ? 'day' : 'days'}`;
}

function functionOf(op: Operation): string {
  return op.decoded_function ?? op.function ?? 'invoke_contract';
}

/**
 * The reputation heuristic itself, shared by the in-memory and the database
 * paths so the two can never drift apart.
 * 6 pts per invocation (cap 60) + 10 pts per distinct function (cap 40).
 *
 * @deprecated Trivially farmed and no longer displayed (#1120).
 */
function scoreOf(invocations: number, uniqueFunctions: number): number {
  return Math.min(100, Math.min(60, invocations * 6) + Math.min(40, uniqueFunctions * 10));
}

/**
 * Compute display stats + a transparent reputation score from operations.
 * The score is a simple, explainable heuristic (not gameable signal yet):
 * volume of successful invocations + diversity of functions exercised.
 */
export function computeStats(operations: Operation[] | null | undefined): ProfileStats {
  const source = Array.isArray(operations) ? operations : [];
  const successful = source.filter((op) => op.transaction_successful !== false);
  const uniqueFunctions = new Set(successful.map(functionOf)).size;
  const invocations = successful.length;
  return { invocations, uniqueFunctions, reputation: scoreOf(invocations, uniqueFunctions) };
}

/**
 * Best-effort list of every handle in the database (indexer-synced on-chain
 * attestations). Returns `[]` on any failure (no `DATABASE_URL`, unreachable
 * DB) so callers degrade to the chain layer alone. The DB client is imported
 * lazily, like `safeDbProfile`.
 */
export async function safeDbHandles(db: ProfilesDb = defaultProfilesDb): Promise<string[]> {
  try {
    return await db.listHandles();
  } catch {
    return [];
  }
}

/**
 * Best-effort list of every handle currently bound on the Identity Registry,
 * read live from the chain. This is what makes the sitemap correct before —
 * or entirely without — an indexer sync: a handle claimed on-chain is listed
 * as soon as the binding exists. Returns `[]` when no registry is configured
 * or the RPC is unreachable, and imports `lib/directory` lazily to keep the
 * module graph acyclic (`directory` imports back from here).
 */
export async function safeChainHandles(): Promise<string[]> {
  if (!isRegistryConfigured()) return [];
  try {
    const { fetchLiveDirectory } = await import('./directory.ts');
    const entries = await fetchLiveDirectory();
    return entries?.map((e) => e.handle) ?? [];
  } catch {
    return [];
  }
}

/**
 * Every public handle for surfaces like the sitemap and OG images: the
 * database unioned with live on-chain bindings, de-duplicated and sorted.
 * Mirrors `getProfile`'s two layers, so anything that renders at
 * `/p/{handle}` is also listed. Each source degrades to `[]` on its own, so
 * with nothing provisioned this is empty.
 */
export async function listAllHandles(db: ProfilesDb = defaultProfilesDb): Promise<string[]> {
  const [fromDb, fromChain] = await Promise.all([safeDbHandles(db), safeChainHandles()]);
  return [...new Set([...fromDb, ...fromChain])].sort((a, b) => a.localeCompare(b));
}

/** Alias of `listAllHandles`, kept for callers (tRPC `profile.list`) that use this name. */
export async function listHandles(db: ProfilesDb = defaultProfilesDb): Promise<string[]> {
  return listAllHandles(db);
}

/**
 * Best-effort database lookup. Returns null on ANY failure — no `DATABASE_URL`,
 * unreachable DB, empty result — so callers degrade gracefully to the chain
 * layer instead of throwing a 500. The DB client is imported
 * lazily so the web app
 * never hard-depends on Postgres being present.
 */
export async function safeDbProfile(
  handle: string,
  db: ProfilesDb = defaultProfilesDb,
): Promise<Profile | null> {
  if (!isValidHandle(handle)) return null;
  return (await lookupDbProfile(handle, db)).profile;
}

/** The database layer of `resolveProfileWithDeps`: a failed query is no answer. */
async function lookupDbProfile(
  handle: string,
  db: ProfilesDb = defaultProfilesDb,
): Promise<ProfileResolution> {
  try {
    return { profile: await db.findProfile(handle.toLowerCase()), answered: true };
  } catch {
    return { profile: null, answered: false };
  }
}

/**
 * Prisma implementation of `ProfilesDb.findProfile`; live profiles only. Throws
 * when the database is configured but the query fails.
 */
async function dbFindProfile(handle: string): Promise<Profile | null> {
  if (!process.env.DATABASE_URL) return null;
  const { prisma } = await import('@signet/db');
  const row = await prisma.profile.findFirst({
    where: liveProfileWhere(handle),
    include: { wallets: { where: { isPrimary: true, source: 'onchain' }, take: 1 } },
  });
  if (!row) return null;
  return {
    name: row.displayName ?? row.handle,
    wallet: row.wallets[0]?.pubkey ?? '',
    bio: row.bio ?? '',
    joined: row.createdAt.toISOString().slice(0, 10),
    source: 'database',
  };
}

/** Prisma implementation of `ProfilesDb.listHandles`; live profiles only. */
async function dbListHandles(): Promise<string[]> {
  if (!process.env.DATABASE_URL) return [];
  try {
    const { prisma } = await import('@signet/db');
    const rows = await prisma.profile.findMany({
      where: LIVE_PROFILE_FILTER,
      select: { handle: true },
    });
    return rows.map((r) => r.handle);
  } catch {
    return [];
  }
}

/**
 * A Stellar `Address`: either a `G…` account or a `C…` contract StrKey. The
 * registry binds a handle to an `Address`, so a contract-controlled identity
 * (a multisig or an account abstraction wallet) is just as valid as a
 * classic account and must not be dropped here.
 */
const ADDRESS_RE = /^[GC][A-Z2-7]{55}$/;

/**
 * Decode the return value of `resolve(handle) -> Option<Address>` into an
 * address string, or null when the handle is unbound (`None` decodes to null)
 * or the response isn't the shape we expect. Pure and exported so the decode
 * can be tested without touching the network.
 */
export function decodeResolvedAddress(value: unknown): string | null {
  return typeof value === 'string' && ADDRESS_RE.test(value) ? value : null;
}

/**
 * Source account for read-only simulation. Simulating a view call never reads
 * the source account's balance or sequence, so the well-known null account is
 * used rather than a funded one — a lookup must not require an account to
 * exist, and reusing a constant avoids generating a throwaway keypair per
 * request.
 */
const SIMULATION_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

/**
 * Best-effort on-chain resolution of a handle to a profile. Reads the Identity
 * Registry's `resolve(handle) -> Option<Address>` view through a read-only
 * Soroban RPC simulation — no signature, no fee, nothing submitted — and, when
 * the handle is bound, returns a minimal profile built from that binding.
 *
 * Returns null on ANY miss: registry not deployed, handle unbound, RPC
 * unreachable, malformed response. `getProfile` then reports a miss rather
 * than throwing a 500. The stellar-sdk is imported lazily so the database
 * path never pays to load it.
 *
 * Only the handle→wallet binding is authoritative on-chain; presentation
 * fields live off-chain, so `name` falls back to the handle and `bio` stays
 * empty until the indexer or database fills them in. `joined` is likewise left
 * empty: the binding ledger's close time isn't part of the `resolve` response,
 * and inventing a date would be worse than omitting one.
 */
export async function safeChainProfile(handle: string): Promise<Profile | null> {
  return (await lookupChainProfile(handle)).profile;
}

/**
 * The chain layer of `resolveProfileWithDeps`. The registry answered when the
 * simulation came back: bound, unbound or archived. No configured registry, an
 * unreachable RPC or a simulation error is no answer.
 */
async function lookupChainProfile(handle: string): Promise<ProfileResolution> {
  if (!isValidHandle(handle)) return { profile: null, answered: true };
  if (!isRegistryConfigured()) return { profile: null, answered: false };

  try {
    const { rpc, Account, BASE_FEE, Contract, TransactionBuilder, nativeToScVal, scValToNative } =
      await import('@stellar/stellar-sdk');

    const server = new rpc.Server(SOROBAN_RPC_URL, { allowHttp: ALLOW_HTTP });
    const contract = new Contract(REGISTRY_CONTRACT_ID);
    const tx = new TransactionBuilder(new Account(SIMULATION_SOURCE, '0'), {
      fee: BASE_FEE,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(contract.call('resolve', nativeToScVal(handle, { type: 'string' })))
      .setTimeout(30)
      .build();

    const sim = await server.simulateTransaction(tx);
    // An archived persistent entry simulates "as if" it were present and
    // reports what must be restored in `restorePreamble`. `isSimulationRestore`
    // is the SDK's own guard for that and additionally requires the preamble to
    // carry `transactionData` — a preamble without it names nothing to restore.
    if (rpc.Api.isSimulationRestore(sim)) {
      return {
        profile: {
          name: handle,
          wallet: '',
          bio: '',
          joined: '',
          source: 'chain',
          archived: true,
        },
        answered: true,
      };
    }
    if (rpc.Api.isSimulationError(sim) || !sim.result) return { profile: null, answered: false };

    // `resolve` returned: a wallet, or None for an unbound handle.
    const wallet = decodeResolvedAddress(scValToNative(sim.result.retval));
    if (!wallet) return { profile: null, answered: true };

    return {
      profile: { name: handle, wallet, bio: '', joined: '', source: 'chain' },
      answered: true,
    };
  } catch {
    return { profile: null, answered: false };
  }
}

/** The `Operation` row columns `mapDbOperation` reads. */
export interface DbOperationRow {
  id: string;
  type: string;
  function: string | null;
  decodedFunction: string | null;
  contractAddress?: string | null;
  sourceAccount: string | null;
  createdAt: Date;
  transactionHash: string | null;
  successful: boolean;
  balanceChanges: unknown;
}

/** Maps a Prisma `Operation` row to the Horizon-shaped `Operation` the UI uses. */
function mapDbOperation(op: DbOperationRow): Operation {
  return {
    id: op.id,
    type: op.type,
    function: op.function ?? undefined,
    decoded_function: op.decodedFunction ?? undefined,
    contract: op.contractAddress ?? undefined,
    source_account: op.sourceAccount ?? undefined,
    created_at: op.createdAt.toISOString(),
    transaction_hash: op.transactionHash ?? undefined,
    transaction_successful: op.successful,
    asset_balance_changes:
      (op.balanceChanges as unknown as Operation['asset_balance_changes']) ?? undefined,
  };
}

/**
 * Newest indexer rows read per wallet. Like the Horizon cap, this bounds the
 * query rather than the developer's history, so a wallet that fills the window
 * yields a partial record — reported as `truncated`, never rendered as whole.
 */
export const DB_OPERATIONS_PER_WALLET = 100;

/**
 * Best-effort lookup of indexer-populated operations for a handle, together
 * with the completeness of the read. Returns null on any failure (no DB,
 * unreachable, error) so `getOperationsResult` falls back to Horizon. Maps DB rows to the Horizon-shaped `Operation` the UI uses.
 *
 * Capped at 100 rows — this powers dashboard stats and OG images, which only
 * need a representative recent sample, not the full history. Callers that
 * need real pagination over the complete set must use `getPagedOperations`.
 */
export async function safeDbOperationsResult(
  handle: string,
  db: ProfilesDb = defaultProfilesDb,
): Promise<Omit<OperationsResult, 'source'> | null> {
  if (!isValidHandle(handle)) return null;
  try {
    return await db.findOperations(handle.toLowerCase());
  } catch {
    return null;
  }
}

/** Prisma implementation of `ProfilesDb.findOperations`; live profiles only. */
async function dbFindOperations(handle: string): Promise<Omit<OperationsResult, 'source'> | null> {
  if (!process.env.DATABASE_URL) return null;
  try {
    const { prisma } = await import('@signet/db');
    const profile = await prisma.profile.findFirst({
      where: liveProfileWhere(handle),
      include: {
        wallets: {
          include: {
            operations: { orderBy: { createdAt: 'desc' }, take: DB_OPERATIONS_PER_WALLET },
          },
        },
      },
    });
    if (!profile) return null;
    // A wallet whose window came back full has older rows we did not read.
    let truncated = false;
    for (const wallet of profile.wallets) {
      if (wallet.operations.length >= DB_OPERATIONS_PER_WALLET) truncated = true;
    }
    const operations = profile.wallets
      .flatMap((w) => w.operations)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map(mapDbOperation);
    return { operations, truncated, cap: truncated ? DB_OPERATIONS_PER_WALLET : null };
  } catch {
    return null;
  }
}

export interface PagedOperations {
  data: Operation[];
  /** True count of operations backing this handle, not capped to a page. */
  total: number;
}

/**
 * Paginated, DB-backed lookup of every operation for a handle — unlike
 * `safeDbOperations`, this is not capped at 100 rows. Paging is a keyset
 * cursor on `(createdAt, id)`, with `offset`/`limit` still accepted for
 * callers that page by position, and `total` comes from a real `count`, so a
 * caller paging past the first 100 rows still gets its data and an honest
 * total instead of an empty page with a stale count.
 *
 * Returns null when there's no database, the handle doesn't resolve to a
 * profile in it, or the query fails — callers fall back to `getOperations`
 * (Horizon) in that case, same as `safeDbOperations`.
 */
export interface PagedOperationsOptions {
  cursor?: { createdAt: string; id: string } | null;
  offset?: number;
  limit?: number;
}

export type PagedOperationsPagination = number | PagedOperationsOptions;

export async function getPagedOperations(
  handle: string,
  pagination: PagedOperationsPagination,
  limit = 25,
  db: ProfilesDb = defaultProfilesDb,
): Promise<(PagedOperations & { hasMore?: boolean }) | null> {
  if (!isValidHandle(handle)) return null;
  try {
    return await db.findPagedOperations(handle.toLowerCase(), pagination, limit);
  } catch {
    return null;
  }
}

/** Prisma implementation of `ProfilesDb.findPagedOperations`; live profiles only. */
async function dbFindPagedOperations(
  handle: string,
  pagination: PagedOperationsPagination,
  limit = 25,
): Promise<(PagedOperations & { hasMore?: boolean }) | null> {
  if (!process.env.DATABASE_URL) return null;
  try {
    const { prisma } = await import('@signet/db');
    return await findPagedOperationsWith(
      prisma as unknown as PagedOperationsClient,
      handle,
      pagination,
      limit,
    );
  } catch {
    return null;
  }
}

/** The slice of the Prisma client `findPagedOperationsWith` reads through. */
export interface PagedOperationsClient {
  profile: {
    findFirst(args: unknown): Promise<{ wallets: Array<{ id: string }> } | null>;
  };
  operation: {
    findMany(args: unknown): Promise<DbOperationRow[]>;
    count(args: unknown): Promise<number>;
  };
}

/**
 * The query behind `dbFindPagedOperations`, over an injected client so tests
 * can drive the row mapping without Postgres.
 */
export async function findPagedOperationsWith(
  prisma: PagedOperationsClient,
  handle: string,
  pagination: PagedOperationsPagination,
  limit = 25,
): Promise<(PagedOperations & { hasMore?: boolean }) | null> {
  const profile = await prisma.profile.findFirst({
    where: liveProfileWhere(handle),
    include: { wallets: { select: { id: true } } },
  });
  if (!profile) return null;

  const walletIds = profile.wallets.map((w) => w.id);
  if (walletIds.length === 0) return { data: [], total: 0, hasMore: false };

  let cursor: { createdAt: string; id: string } | null | undefined;
  let offset: number | undefined;
  let actualLimit = limit;

  if (typeof pagination === 'number') {
    offset = pagination;
  } else if (typeof pagination === 'object' && pagination !== null) {
    cursor = pagination.cursor;
    offset = pagination.offset;
    if (pagination.limit !== undefined) actualLimit = pagination.limit;
  }

  const walletWhere = { walletId: { in: walletIds } };
  let whereClause: any = walletWhere;

  if (cursor) {
    const cursorDate = new Date(cursor.createdAt);
    whereClause = {
      ...walletWhere,
      OR: [{ createdAt: { lt: cursorDate } }, { createdAt: cursorDate, id: { lt: cursor.id } }],
    };
  }

  const [rows, total] = await Promise.all([
    prisma.operation.findMany({
      where: whereClause,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(offset !== undefined && !cursor ? { skip: offset } : {}),
      take: actualLimit + 1,
    }),
    prisma.operation.count({ where: walletWhere }),
  ]);

  const hasMore = rows.length > actualLimit;
  const pageRows = hasMore ? rows.slice(0, actualLimit) : rows;

  return { data: pageRows.map(mapDbOperation), total, hasMore };
}

/**
 * Indexer operations without completeness metadata, for callers that only need
 * the rows. Prefer `safeDbOperationsResult` wherever the result is displayed.
 */
export async function safeDbOperations(handle: string): Promise<Operation[] | null> {
  const result = await safeDbOperationsResult(handle);
  return result ? result.operations : null;
}

/**
 * Best-effort database aggregation of a profile's stats over the Operation
 * rows that are currently retained. `safeDbOperationsResult` reads a capped
 * window per wallet, so stats derived from it can be lower bounds; this instead
 * pushes a `count` and a `distinct` into the database, so the invocation
 * count, function diversity and score are exact for the configured retention
 * window. When operation pruning is disabled, that window is the full indexed
 * history.
 *
 * Returns null when there is no database or the handle resolves to nothing in
 * it. A profile with linked wallets but zero retained activity returns a real
 * zeroed aggregate so the caller can label that zero with the retention scope
 * instead of mistaking it for a lifetime total.
 */
export async function safeDbProfileStats(
  handle: string,
  db: ProfilesDb = defaultProfilesDb,
): Promise<ProfileStats | null> {
  if (!isValidHandle(handle)) return null;
  try {
    return await db.findStats(handle.toLowerCase());
  } catch {
    return null;
  }
}

/** Prisma implementation of `ProfilesDb.findStats`; live profiles only. */
async function dbFindStats(handle: string): Promise<ProfileStats | null> {
  if (!process.env.DATABASE_URL) return null;
  try {
    const { prisma } = await import('@signet/db');
    const profile = await prisma.profile.findFirst({
      where: liveProfileWhere(handle),
      select: { id: true, wallets: { select: { id: true } } },
    });
    if (!profile || profile.wallets.length === 0) return null;
    const walletIds = profile.wallets.map((w) => w.id);

    const where = { walletId: { in: walletIds }, successful: true };
    const [invocations, distinctOps] = await Promise.all([
      prisma.operation.count({ where }),
      prisma.operation.findMany({
        where,
        select: { function: true, decodedFunction: true },
        distinct: ['function', 'decodedFunction'],
      }),
    ]);

    // Zero is still meaningful for a retention-scoped aggregate: a previously
    // active profile can legitimately age down to zero once all of its indexed
    // operations leave the configured window. Returning the aggregate lets the
    // caller label that zero with the retention scope instead of presenting it
    // as an unqualified lifetime value.
    const uniqueFunctions = new Set(
      distinctOps.map((op) => op.decodedFunction ?? op.function ?? 'invoke_contract'),
    ).size;

    return { invocations, uniqueFunctions, reputation: scoreOf(invocations, uniqueFunctions) };
  } catch {
    return null;
  }
}

/**
 * Pick between a database aggregate and stats computed from the operations the
 * caller has. A zero aggregate next to a non-empty operations list means the
 * indexer has not scanned those wallets yet (Horizon or another layer served
 * the list), so the operations win and are reported as a lower bound; a zero
 * aggregate with no operations is a genuine zero for the retention window.
 */
export function resolveProfileStats(
  dbStats: ProfileStats | null,
  operations: Operation[],
  retentionDays: number,
): ProfileStatsResult {
  if (dbStats && (dbStats.invocations > 0 || operations.length === 0)) {
    return {
      ...dbStats,
      exact: true,
      retentionWindowDays: retentionDays === 0 ? null : retentionDays,
    };
  }
  return { ...computeStats(operations), exact: false, retentionWindowDays: null };
}

/**
 * Stats for a handle, preferring an exact database aggregate over the retained
 * Operation rows and falling back to computing over the operations the caller
 * already has. `exact` says whether the represented scope is complete;
 * `retentionWindowDays` says when that scope is a time-bounded retention
 * window rather than lifetime history. When `exact` is false the numbers can
 * inherit truncation from the operation window and must be qualified as lower
 * bounds.
 */
export async function getProfileStats(
  handle: string,
  operations?: Operation[] | null,
): Promise<ProfileStatsResult> {
  const dbStats = await safeDbProfileStats(handle);
  if (dbStats && dbStats.invocations > 0) {
    return resolveProfileStats(dbStats, [], getOperationsRetentionDays());
  }
  const ops = operations ?? (await getOperations(handle));
  return resolveProfileStats(dbStats, ops, getOperationsRetentionDays());
}
