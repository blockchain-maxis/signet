/**
 * `GET /api/v1/evidence` data loader (#1172).
 *
 * DRAFT NOTE: Uses injectable loader callbacks for #1162 provenance and
 * database activity; wired to the live DB and #1162 loader once #1161/#1162 merge.
 */

import {
  buildActivityCallers,
  CALLER_FIELD_TEXT,
  type ActivityCallers,
  type InvocationRow,
} from './evidence-callers.ts';

export { CALLER_FIELD_TEXT };
export type { ActivityCallers, InvocationRow };

export const MAX_EVIDENCE_CONTRACTS = 20;
export const EVIDENCE_CONCURRENCY = 4;

const CONTRACT_ID_RE = /^C[A-Z2-7]{55}$/;

export type EvidenceFlag =
  | 'factory_created'
  | 'creator_unknown'
  | 'not_indexed'
  | 'activity_window_partial'
  | 'testnet_only'
  | 'not_deployed_by_applicant';

export const FLAG_TEXT: Readonly<Record<EvidenceFlag, string>> = {
  factory_created:
    'This contract was created by another contract (a factory), so the deployer wallet cannot be proven directly.',
  creator_unknown: 'Signet could not determine which account or contract created this contract.',
  not_indexed:
    'This contract is not indexed in the database, so 30-day activity counts are unavailable.',
  activity_window_partial:
    '30-day activity counts cover only a partial window or represent a lower bound.',
  testnet_only: 'This evidence was read from a non-mainnet network.',
  not_deployed_by_applicant:
    'The contract creator does not match any wallet bound to the applicant handle.',
};

export interface EvidenceWallet {
  address: string;
  source: string;
}

export interface EvidenceActivity {
  invocations30d: number | null;
  distinctCallers30d: number | null;
  lastActivity: string | null;
  countedSince: string | null;
  totalIsFloor: boolean;
  source: 'db' | 'none';
  callers?: ActivityCallers;
}

export interface EvidenceContractResult {
  address: string;
  deployedByApplicant: 'yes' | 'no' | 'unknown';
  attribution: { wallet: string; method: string } | null;
  deployer: { address: string | null; factoryCreated: boolean } | null;
  verification: { status: 'verified' | 'mismatched' | 'unverified' } | null;
  activity: EvidenceActivity;
  flags: EvidenceFlag[];
}

export interface EvidenceResponse {
  handle: string;
  network: string;
  generatedAt: string;
  wallets: EvidenceWallet[];
  contracts: EvidenceContractResult[];
}

export interface EvidenceDeps {
  resolveHandle: (handle: string) => Promise<{ wallets: EvidenceWallet[] } | null>;
  loadContract: (
    address: string,
    wallets: EvidenceWallet[],
  ) => Promise<{
    deployedByApplicant: 'yes' | 'no' | 'unknown';
    attribution: { wallet: string; method: string } | null;
    deployer: { address: string | null; factoryCreated: boolean } | null;
    verification: { status: 'verified' | 'mismatched' | 'unverified' } | null;
    activity: EvidenceActivity;
    /** Optional 30-day invocation rows used to compute `activity.callers` (#1188). */
    invocationRows?: readonly InvocationRow[];
  }>;
  /** Optional Horizon `create_account` creator lookup for `othersFundedByApplicant` (#1188). */
  getAccountCreator?: (account: string) => Promise<string | null>;
  network?: string;
  now?: () => Date;
  concurrency?: number;
}

export type ParseContractsResult =
  | { ok: true; contracts: string[] }
  | { ok: false; code: 'bad_request'; message: string; details: Record<string, unknown> };

export function parseContractList(raw: string | null): ParseContractsResult {
  if (!raw || !raw.trim()) {
    return {
      ok: false,
      code: 'bad_request',
      message: 'Query parameter "contracts" must list 1 to 20 contract IDs.',
      details: { parameter: 'contracts', max: MAX_EVIDENCE_CONTRACTS },
    };
  }
  const seen = new Set<string>();
  const contracts: string[] = [];
  for (const part of raw.split(',')) {
    const id = part.trim();
    if (!id) continue;
    if (!CONTRACT_ID_RE.test(id)) {
      return {
        ok: false,
        code: 'bad_request',
        message: `Invalid contract ID: ${id}`,
        details: { parameter: 'contracts', invalid: id },
      };
    }
    if (!seen.has(id)) {
      seen.add(id);
      contracts.push(id);
    }
  }
  if (contracts.length === 0) {
    return {
      ok: false,
      code: 'bad_request',
      message: 'Query parameter "contracts" must list 1 to 20 contract IDs.',
      details: { parameter: 'contracts', max: MAX_EVIDENCE_CONTRACTS },
    };
  }
  if (contracts.length > MAX_EVIDENCE_CONTRACTS) {
    return {
      ok: false,
      code: 'bad_request',
      message: `Too many contract IDs (maximum is ${MAX_EVIDENCE_CONTRACTS}).`,
      details: { parameter: 'contracts', max: MAX_EVIDENCE_CONTRACTS },
    };
  }
  return { ok: true, contracts };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export type EvidenceResult =
  | { ok: true; data: EvidenceResponse }
  | {
      ok: false;
      status: 400 | 404 | 503;
      code: string;
      message: string;
      details?: Record<string, unknown>;
    };

const NO_ACTIVITY: EvidenceActivity = {
  invocations30d: null,
  distinctCallers30d: null,
  lastActivity: null,
  countedSince: null,
  totalIsFloor: false,
  source: 'none',
};

export async function getEvidence(
  handle: string,
  rawContracts: string | null,
  deps: EvidenceDeps,
): Promise<EvidenceResult> {
  const parsed = parseContractList(rawContracts);
  if (!parsed.ok) {
    return {
      ok: false,
      status: 400,
      code: parsed.code,
      message: parsed.message,
      details: parsed.details,
    };
  }

  let profile: { wallets: EvidenceWallet[] } | null;
  try {
    profile = await deps.resolveHandle(handle);
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'unavailable',
      message: 'Handle lookup is currently unavailable.',
    };
  }

  if (!profile) {
    return {
      ok: false,
      status: 404,
      code: 'not_found',
      message: `Handle "${handle}" is not bound.`,
    };
  }

  const now = (deps.now ?? (() => new Date()))();
  const network = deps.network ?? 'testnet';
  const thirtyDaysAgoMs = now.getTime() - 30 * 24 * 60 * 60 * 1_000;
  const concurrency = deps.concurrency ?? EVIDENCE_CONCURRENCY;

  const contracts = await mapWithConcurrency(parsed.contracts, concurrency, async (address) => {
    try {
      const item = await deps.loadContract(address, profile!.wallets);
      const flags: EvidenceFlag[] = [];
      if (item.deployer?.factoryCreated) flags.push('factory_created');
      if (!item.deployer || !item.deployer.address) flags.push('creator_unknown');
      if (item.activity.source === 'none') flags.push('not_indexed');
      if (
        item.activity.source === 'db' &&
        (item.activity.totalIsFloor ||
          (item.activity.countedSince !== null &&
            Date.parse(item.activity.countedSince) > thirtyDaysAgoMs))
      ) {
        flags.push('activity_window_partial');
      }
      if (network !== 'mainnet') flags.push('testnet_only');
      if (item.deployedByApplicant === 'no') flags.push('not_deployed_by_applicant');

      const applicantWalletAddresses = profile!.wallets.map((w) => w.address);
      let activity = item.activity;
      if (item.invocationRows && !activity.callers) {
        const callers = await buildActivityCallers(item.invocationRows, applicantWalletAddresses, {
          getCreator: deps.getAccountCreator,
        });
        activity = { ...activity, callers };
      }

      return {
        address,
        deployedByApplicant: item.deployedByApplicant,
        attribution: item.attribution,
        deployer: item.deployer,
        verification: item.verification,
        activity,
        flags,
      };
    } catch {
      const flags: EvidenceFlag[] = ['creator_unknown', 'not_indexed'];
      if (network !== 'mainnet') flags.push('testnet_only');
      return {
        address,
        deployedByApplicant: 'unknown' as const,
        attribution: null,
        deployer: null,
        verification: null,
        activity: NO_ACTIVITY,
        flags,
      };
    }
  });

  return {
    ok: true,
    data: {
      handle,
      network,
      generatedAt: now.toISOString(),
      wallets: profile.wallets,
      contracts,
    },
  };
}
