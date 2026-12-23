import {
  getProfile,
  getOperationsResultWithDeps,
  getProfileStats,
  type Profile,
  type Operation,
  type OperationsSource,
  type ProfileStatsResult,
  type OperationsResult,
} from './profiles.ts';
import {
  getProfileContractsWithDeps,
  defaultHorizon,
  type ProfileContract,
  type ProfileContractsResult,
  type ProfileContractsDb,
} from './profile-contracts.ts';
import { fetchHorizonOperations, type HorizonOperationsResult } from './server/horizon.ts';
import { getProfileOperationsView, type ProfileOperationsView } from './profile-operations.ts';
import { timed } from './server/timing.ts';

export interface ProfilePageData {
  profile: Profile;
  operations: Operation[];
  /** The real number of operations backing the handle, not the page size. */
  total: number;
  truncated: boolean;
  cap: number | null;
  source: OperationsSource;
  stats: ProfileStatsResult;
  contracts: ProfileContract[];
  contractsTruncated: boolean;
  contractsCap: number | null;
  multiWallet: boolean;
}

export interface ProfilePageDeps {
  getProfile?: (handle: string) => Promise<Profile | null>;
  getOperationsResult?: (handle: string) => Promise<OperationsResult>;
  getProfileOperationsView?: (handle: string) => Promise<ProfileOperationsView>;
  getProfileContracts?: (handle: string) => Promise<ProfileContractsResult>;
  getProfileStats?: (handle: string, operations: Operation[]) => Promise<ProfileStatsResult>;
  fetchHorizonOperations?: (wallet: string) => Promise<HorizonOperationsResult | null>;
  db?: ProfileContractsDb;
}

/** The operations part of `/p/{handle}`: the first page and how complete it is. */
export type ProfileOperationsData = Pick<
  ProfilePageData,
  'operations' | 'total' | 'truncated' | 'cap' | 'source'
>;

/** The deployed-contracts part of `/p/{handle}`. */
export type ProfileContractsData = Pick<
  ProfilePageData,
  'contracts' | 'contractsTruncated' | 'contractsCap' | 'multiWallet'
>;

/**
 * The slow parts of `/p/{handle}`, each its own promise, so the page can send
 * the header and wallet first and stream each section as it lands (#1119).
 */
export interface ProfileSections {
  operations: Promise<ProfileOperationsData>;
  contracts: Promise<ProfileContractsData>;
  stats: Promise<ProfileStatsResult>;
}

/**
 * Loads all data needed to render `/p/{handle}`.
 *
 * Resolves the profile first, then the sections of `loadProfileSections`.
 * Returns `null` when the profile cannot be found.
 */
export async function loadProfilePageData(
  handle: string,
  deps: ProfilePageDeps = {},
): Promise<ProfilePageData | null> {
  const profile = await (deps.getProfile ?? getProfile)(handle);
  if (!profile) return null;

  const sections = loadProfileSections(handle, profile, deps);
  const [operations, contracts, stats] = await Promise.all([
    sections.operations,
    sections.contracts,
    sections.stats,
  ]);
  return { profile, ...operations, ...contracts, stats };
}

/**
 * Starts the reads behind a resolved profile's sections and returns at once.
 *
 * The first operations page and the contracts start together; the stats wait
 * for the operations and aggregate everything that layer returned rather than
 * the rendered page (#899). One Horizon walk serves both reads.
 */
export function loadProfileSections(
  handle: string,
  profile: Profile,
  deps: Omit<ProfilePageDeps, 'getProfile'> = {},
): ProfileSections {
  const rawFetcher = deps.fetchHorizonOperations ?? fetchHorizonOperations;
  const horizonMemo = new Map<string, Promise<HorizonOperationsResult | null>>();
  const horizonFetcher = (w: string) => {
    let p = horizonMemo.get(w);
    if (!p) {
      p = rawFetcher(w);
      horizonMemo.set(w, p);
    }
    return p;
  };

  const getOpsFn =
    deps.getOperationsResult ??
    ((h: string) =>
      getOperationsResultWithDeps(h, {
        profile,
        fetchHorizonOperations: horizonFetcher,
      }));

  const getContractsFn =
    deps.getProfileContracts ??
    ((h: string) =>
      getProfileContractsWithDeps(h, {
        horizon: {
          boundWallet: async () => profile.wallet,
          listOperations: async (w: string) => {
            const res = await horizonFetcher(w);
            if (!res) return null;
            return {
              operations: res.operations.map((op) => ({
                type: op.type,
                function: op.function,
                transactionHash: op.transaction_hash ?? null,
                createdAt: op.created_at,
              })),
              truncated: res.truncated,
            };
          },
          getResultMetaXdr: defaultHorizon.getResultMetaXdr,
        },
        db: deps.db,
      }));

  const getStatsFn = deps.getProfileStats ?? getProfileStats;

  const getOperationsViewFn =
    deps.getProfileOperationsView ??
    ((h: string) => getProfileOperationsView(h, { getOperationsResult: getOpsFn }));

  const operationsView = getOperationsViewFn(handle);
  const contractsResult = timed('contracts', () => getContractsFn(handle));

  // Stats aggregate the whole result the operations layer returned, not just
  // the page rendered below: without a database they are computed from these
  // operations, so a 25-row page would undercount invocations and functions
  // and show the sample as an exact total (#899).
  const stats = operationsView.then((view) =>
    timed('stats', () => getStatsFn(handle, view.statsOperations)),
  );

  return {
    operations: operationsView.then((view) => ({
      operations: view.operations,
      total: view.total,
      truncated: view.truncated,
      cap: view.cap,
      source: view.source,
    })),
    contracts: contractsResult.then((result) => ({
      contracts: result.contracts,
      contractsTruncated: result.truncated,
      contractsCap: result.cap,
      multiWallet: result.multiWallet,
    })),
    stats,
  };
}
