import { rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import {
  ALLOW_HTTP,
  REGISTRY_CONTRACT_ID,
  SOROBAN_RPC_URL,
  isRegistryConfigured,
} from './chain.ts';
import { isValidHandle } from './profiles.ts';
import {
  boundCount,
  isRegistryConfigured as registryConfiguredNow,
  resolveHandleDetailed,
  type RegistryReadOptions,
} from './server/registry-read.ts';

/**
 * Public handle directory (powers `/handles`).
 *
 * Two different reads, for two different jobs:
 *
 *   1. **Discovery** — which handles might be bound at all. Two sources, in
 *      preference order:
 *
 *      - `fetchIndexedDirectory` reads the indexer's Postgres tables, which
 *        the attestation worker (apps/indexer/src/workers/attestation.ts)
 *        keeps current from the same event stream *with a persisted cursor*.
 *        That cursor is the whole point: the worker accumulates bindings
 *        across ticks, so the database remembers claims from any point in the
 *        registry's history, not just recent ones.
 *      - `fetchLiveDirectory` reconstructs handles from the Identity
 *        Registry's `claimed`/`released`/`revoked`/`transferred` event stream
 *        over Soroban RPC, with
 *        no cursor between requests. A public RPC endpoint only serves events
 *        within a bounded window (see
 *        `EVENT_WINDOW_LEDGERS` below), so this sees only bindings claimed
 *        inside that window — about 7 days. Everything older is
 *        invisible to it, permanently.
 *
 *      The database is used whenever one is configured and readable; the
 *      event stream is the fallback for deployments without an indexer, and
 *      for a database that is configured but unreachable. Which one answered
 *      is reported as `Directory.source`, because it determines what the page
 *      can honestly say about a listing shorter than the registry's `count()`.
 *
 *   2. **Confirmation** — `listDirectory` then asks the contract directly,
 *      via `resolveHandleDetailed`, whether each candidate is *actually* bound
 *      right now, and reads the registry's own `count()` as an upper bound on the
 *      total (see `boundTotal` for why it is a bound, not a truth).
 *
 * The second step is what keeps the page honest, whichever source discovered
 * a candidate. Discovery alone can be stale — a database row or an event can
 * describe a binding that no longer resolves — so candidates that do not
 * resolve carry `bound: false` and are never presented as live bindings. One
 * whose on-chain entry expired carries `archived: true` as well: it can be
 * restored, so the page lists it, labelled, instead of hiding it.
 *
 * No database is *required*: with none configured the page still works off
 * the event stream. No registry, on the other hand, means there is nothing
 * to confirm against, so the directory is empty and says why
 * (`registryConfigured: false`).
 */

export type DirectoryEntry = { handle: string; wallet: string };

type RawEvent = {
  kind: 'claimed' | 'released' | 'revoked' | 'transferred';
  handle: string;
  wallet: string;
  from?: string;
};

/**
 * How far back to scan on every request (no cursor persisted between requests).
 * 120,000 ledgers is about 7 days, all that the public RPC keeps; the scan never
 * starts before the oldest ledger the endpoint reports.
 */
const EVENT_WINDOW_LEDGERS = Number(process.env.REGISTRY_EVENT_WINDOW_LEDGERS ?? 120_000);
/**
 * One `getEvents` call looks at no more than this many ledgers and then returns,
 * as a success, whatever it found. A longer range has to be asked for in parts.
 */
const LEDGERS_PER_CALL = 10_000;
const EVENTS_PER_PAGE = 200;
/** Safety cap per part, so a misbehaving RPC can't turn this into an unbounded loop. */
const MAX_PAGES = 50;

// Re-exported so existing `lib/directory` importers keep their entry point;
// the registry/RPC configuration itself now lives in `lib/chain.ts`, shared
// with profile resolution.
export { isRegistryConfigured };

/**
 * Decode a raw contract event into a binding change, or null if it isn't
 * one we care about (wrong topic, malformed payload). Mirrors
 * apps/indexer/src/workers/attestation.ts's `decodeEvent` — duplicated
 * rather than shared, since the web app and the indexer are separately
 * deployable services with no shared stellar-events package yet.
 *
 * The contract publishes:
 *   topics = [ symbol("claimed"|"released"|"revoked"), string(handle) ], data = address(wallet)
 * `revoked` (emitted by `admin_revoke`) unbinds the handle just like
 * `released`; omitting it left revoked handles rendering in the directory.
 */
export function decodeEvent(topics: xdr.ScVal[], value: xdr.ScVal): RawEvent | null {
  try {
    if (topics.length < 2) return null;
    const kind = scValToNative(topics[0]!) as string;
    const handle = String(scValToNative(topics[1]!));
    if (!handle || !isValidHandle(handle)) return null;

    if (kind === 'transferred') {
      const pair = scValToNative(value) as unknown[] | null;
      const [from, wallet] = Array.isArray(pair) ? pair : [];
      if (!from || !wallet) return null;
      return { kind, handle, wallet: String(wallet), from: String(from) };
    }

    if (kind !== 'claimed' && kind !== 'released' && kind !== 'revoked') return null;
    const wallet = String(scValToNative(value));
    if (!wallet) return null;
    return { kind, handle, wallet };
  } catch {
    return null;
  }
}

/**
 * Reduce an ordered (oldest → newest) event list to the currently-bound
 * set. A `released` or `revoked` always wins over any earlier `claimed` for
 * the same handle; a `transferred` updates the owner to the new wallet; the
 * reverse is true too if a handle gets claimed again later.
 */
export function reduceBindings(events: RawEvent[]): DirectoryEntry[] {
  const bound = new Map<string, string>();
  for (const ev of events) {
    // `claimed` and `transferred` bind; `released` and `revoked` both unbind.
    if (ev.kind === 'claimed' || ev.kind === 'transferred') bound.set(ev.handle, ev.wallet);
    else bound.delete(ev.handle);
  }
  return [...bound.entries()]
    .map(([handle, wallet]) => ({ handle, wallet }))
    .sort((a, b) => a.handle.localeCompare(b.handle));
}

/**
 * Live directory read straight from the registry's event stream. Returns
 * null (rather than throwing) on any failure — contract not configured,
 * RPC unreachable, malformed response — so callers fall back instead of
 * breaking the page.
 */
export async function fetchLiveDirectory(
  injected?: Pick<rpc.Server, 'getHealth' | 'getEvents'>,
): Promise<DirectoryEntry[] | null> {
  if (!injected && !isRegistryConfigured()) return null;

  try {
    const server = injected ?? new rpc.Server(SOROBAN_RPC_URL, { allowHttp: ALLOW_HTTP });
    const { latestLedger, oldestLedger } = await server.getHealth();
    const first = Math.max(1, oldestLedger, latestLedger - EVENT_WINDOW_LEDGERS);
    const filters = [{ type: 'contract' as const, contractIds: [REGISTRY_CONTRACT_ID] }];

    const scan = async (startLedger: number): Promise<RawEvent[]> => {
      // `endLedger` is exclusive.
      const endLedger = Math.min(startLedger + LEDGERS_PER_CALL, latestLedger + 1);
      const decoded: RawEvent[] = [];
      let res = await server.getEvents({
        filters,
        startLedger,
        endLedger,
        limit: EVENTS_PER_PAGE,
      });
      for (let page = 1; ; page++) {
        for (const e of res.events) {
          // A cursor request has no end, so the last page can run into the next part.
          if (e.ledger >= endLedger) return decoded;
          const ev = decodeEvent(e.topic, e.value);
          if (ev) decoded.push(ev);
        }
        if (res.events.length < EVENTS_PER_PAGE || !res.cursor || page >= MAX_PAGES) return decoded;
        res = await server.getEvents({ filters, cursor: res.cursor, limit: EVENTS_PER_PAGE });
      }
    };

    const starts: number[] = [];
    for (let l = first; l <= latestLedger; l += LEDGERS_PER_CALL) starts.push(l);
    // In ledger order, which `reduceBindings` depends on.
    return reduceBindings((await mapConcurrent(starts, 6, scan)).flat());
  } catch {
    return null;
  }
}

/**
 * Minimal slice of the Prisma client the durable read touches. Declaring it as
 * an interface (the same way `apps/indexer/src/workers/attestation.ts` declares
 * `AttestationStore`) lets tests inject a lightweight stub instead of standing
 * up Postgres, and keeps this module free of a hard `@signet/db` import.
 */
export interface DirectoryStore {
  wallet: {
    findMany(args: {
      where: { source: string; isPrimary: boolean };
      select: { pubkey: true; profile: { select: { handle: true } } };
    }): Promise<{ pubkey: string; profile: { handle: string } | null }[]>;
  };
}

/**
 * Durable directory read, from the indexer's database.
 *
 * The attestation worker writes one `Wallet` row per on-chain binding
 * (`source: 'onchain'`), deleting it again on `released`/`revoked`, and it
 * tracks its position with a persisted ledger cursor. So unlike the event
 * stream, this answer does not decay: a handle claimed a year ago is still
 * here. Only `source: 'onchain'` rows are read — rows from any other source
 * (a CLI link, or a legacy `curated` seed row) are not registry bindings and
 * must never be discovered as if they were.
 *
 * Returns null (never throws) when there is no durable source to read: no
 * `DATABASE_URL`, or a database that is configured but unreachable. Callers
 * fall back to the event stream on null. An empty array is a real answer —
 * "the indexer knows of no bindings" — and is not the same thing.
 */
export async function fetchIndexedDirectory(
  store?: DirectoryStore,
): Promise<DirectoryEntry[] | null> {
  try {
    const db = store ?? (process.env.DATABASE_URL ? await loadPrismaStore() : null);
    if (!db) return null;

    const rows = await db.wallet.findMany({
      where: { source: 'onchain', isPrimary: true },
      select: { pubkey: true, profile: { select: { handle: true } } },
    });

    // A profile owns many wallets but only one primary, so a duplicate handle
    // here would be a data anomaly rather than a normal state; keep the first
    // and stay deterministic instead of rendering the same handle twice.
    const bound = new Map<string, string>();
    for (const row of rows) {
      const handle = row.profile?.handle;
      if (!handle || !isValidHandle(handle) || !row.pubkey) continue;
      if (!bound.has(handle)) bound.set(handle, row.pubkey);
    }

    return [...bound.entries()]
      .map(([handle, wallet]) => ({ handle, wallet }))
      .sort((a, b) => a.handle.localeCompare(b.handle));
  } catch {
    return null;
  }
}

/** Lazily loaded so the web app never hard-depends on Postgres being present. */
async function loadPrismaStore(): Promise<DirectoryStore> {
  const { prisma } = await import('@signet/db');
  return prisma as unknown as DirectoryStore;
}

/**
 * One row of `/handles`. `bound` is the only field the UI may treat as a live
 * binding: it is true only when `resolve(handle)` came back with a wallet just
 * now. `archived` means the entry expired from live storage and can be
 * restored; such a row is never `bound` and carries no wallet. Both are false
 * for a candidate that is unbound or could not be read.
 */
export type DirectoryListing = DirectoryEntry & { bound: boolean; archived: boolean };

/**
 * Which discovery source answered — the fact the page needs to explain a
 * listing shorter than `boundTotal`:
 *
 *   `database` the indexer's durable tables. Nothing has aged out, so a
 *              shortfall means the counter drifted, the indexer is behind, or
 *              a binding lapsed from storage — never "too long ago".
 *   `events`   the registry's event stream only, which a public RPC serves for
 *              about the last 7 days. A shortfall here is expected and
 *              grows without limit as the registry ages.
 *   `none`     neither source could be read (no indexer, and no registry
 *              configured or the RPC failed), so there is nothing to list.
 */
export type DirectorySource = 'database' | 'events' | 'none';

export interface Directory {
  /**
   * Whether an Identity Registry contract is configured for this deployment
   * at all. When it is not, nothing can be confirmed, `entries` is empty and
   * `boundTotal` is null — the page must say so rather than imply the
   * registry is merely unreachable.
   */
  registryConfigured: boolean;
  /**
   * Bound entries first, then archived ones, then discovered-but-unconfirmed
   * candidates; alphabetical within each. Only `bound` entries may be shown or
   * counted as live bindings.
   */
  entries: DirectoryListing[];
  /**
   * The registry's own `count()` — an UPPER BOUND on bound handles, not an
   * authoritative total. The counter is adjusted on claim and release, but a
   * binding whose persistent storage lapses unaccessed emits no event and
   * runs no code, so nothing ever subtracts it: the counter drifts upward
   * permanently and cannot self-correct. Only a `resolve` proves a specific
   * binding is live (that is what `entries[].bound` carries). `null` when
   * the registry could not be read at all (not deployed, not configured,
   * RPC down), which is *not* the same as zero and must not be rendered as
   * one.
   */
  boundTotal: number | null;
  /**
   * Which discovery source produced the candidate set. The page must not
   * describe a shortfall against `boundTotal` without it: "claimed outside the
   * event window" is true of `events` and false of `database`.
   */
  source: DirectorySource;
  /** Total matching candidates before pagination. */
  totalCandidates: number;
  /**
   * Number of candidates on this page that could not be confirmed on-chain.
   * Archived ones are not counted: the chain did answer for them.
   */
  unconfirmedOnPage: number;
  /** Current 1-based page. */
  page: number;
  /** Number of items per page. */
  pageSize: number;
  /** Total pages available. */
  totalPages: number;
}

/** Options for `listDirectory`, plus the injectable durable store for tests. */
export interface DirectoryReadOptions extends RegistryReadOptions {
  /** Override the database read. Tests inject a stub; production omits it. */
  store?: DirectoryStore;
  /** Override the event-stream read. Tests inject a stub; production omits it. */
  liveDirectory?: () => Promise<DirectoryEntry[] | null>;
  /** Optional handle prefix to filter candidates by. */
  q?: string;
  /** 1-based page number to fetch. */
  page?: number;
  /** Number of candidates per page (defaults to 24). */
  pageSize?: number;
  /** Max concurrent resolve simulations (defaults to 8). */
  concurrency?: number;
}

async function mapConcurrent<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = index++;
      results[current] = await fn(items[current]!);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * The list backing `/handles`.
 *
 * Discovers candidates from the durable indexer tables when one is configured
 * — the event stream otherwise — then confirms each one against the contract
 * so a row is only ever marked bound when the chain says so. With no registry
 * configured it returns an empty directory straight away. Degrades instead of
 * throwing: an unreadable registry yields `boundTotal: null` and every
 * candidate unconfirmed, so the page renders an honest caption rather than
 * 500-ing.
 */
export async function listDirectory(options: DirectoryReadOptions = {}): Promise<Directory> {
  const pageSize = Math.max(1, options.pageSize ?? 24);
  const requestedPage = Math.max(1, options.page ?? 1);

  // No registry, nothing to confirm against: a handle the database remembers
  // cannot be shown as bound without a `resolve`, so list nothing. Read per
  // call (not `chain.ts`'s module-level snapshot) so tests can flip it.
  if (!registryConfiguredNow()) {
    return {
      registryConfigured: false,
      entries: [],
      boundTotal: null,
      source: 'none',
      totalCandidates: 0,
      unconfirmedOnPage: 0,
      page: 1,
      pageSize,
      totalPages: 1,
    };
  }

  // Durable first. The event stream is only consulted when there is no
  // database to read, so a deployment with an indexer never pays for an RPC
  // scan whose answer it already has — and never inherits that scan's 7-day
  // horizon. An empty database is also what an indexer that has never run looks
  // like, so the chain is asked then too; its answer is used if it has any.
  const indexed = await fetchIndexedDirectory(options.store);
  const live = indexed?.length ? null : await (options.liveDirectory ?? fetchLiveDirectory)();
  const discovered = live?.length ? live : (indexed ?? live);

  const source: DirectorySource =
    discovered === null ? 'none' : discovered === indexed ? 'database' : 'events';

  let candidates = [...new Set((discovered ?? []).map((e) => e.handle))].sort((a, b) =>
    a.localeCompare(b),
  );

  if (typeof options.q === 'string' && options.q.length > 0) {
    const q = options.q.trim().toLowerCase();
    if (q.length === 0) {
      // empty trimmed query matches all
    } else if (/^[a-z0-9_-]{1,32}$/.test(q)) {
      candidates = candidates.filter((h) => h.startsWith(q));
    } else {
      candidates = [];
    }
  }

  const totalCandidates = candidates.length;
  const totalPages = Math.max(1, Math.ceil(totalCandidates / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const start = (page - 1) * pageSize;
  const pageCandidates = candidates.slice(start, start + pageSize);

  const concurrency = Math.max(1, options.concurrency ?? 8);

  const boundTotal = await boundCount(options);
  const confirmed = await mapConcurrent(pageCandidates, concurrency, async (handle) => {
    const res = await resolveHandleDetailed(handle, options);
    return {
      handle,
      wallet: res.status === 'bound' ? res.wallet : '',
      bound: res.status === 'bound',
      archived: res.status === 'archived',
    };
  });

  // Bound handles lead, then archived ones, then unconfirmed candidates. `candidates` is
  // already sorted, and a stable partition preserves that order inside each group.
  const unconfirmed = confirmed.filter((e) => !e.bound && !e.archived);
  const entries = [
    ...confirmed.filter((e) => e.bound),
    ...confirmed.filter((e) => e.archived),
    ...unconfirmed,
  ];
  const unconfirmedOnPage = unconfirmed.length;

  return {
    registryConfigured: true,
    entries,
    boundTotal,
    source,
    totalCandidates,
    unconfirmedOnPage,
    page,
    pageSize,
    totalPages,
  };
}
