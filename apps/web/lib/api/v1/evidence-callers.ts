/**
 * Applicant-vs-other caller breakdown for `/api/v1/evidence` (#1188).
 *
 * Reports objective counts only — never a threshold or "suspicious" flag.
 */

export const MAX_FUNDING_CHECKS = 25;
export const FUNDING_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;

export const CALLER_FIELD_TEXT = {
  applicantWallets:
    'Invocations and distinct accounts over the last 30 days whose source account is bound to the applicant handle.',
  others:
    'Invocations and distinct accounts over the last 30 days from source accounts not bound to the applicant handle.',
  othersFundedByApplicant:
    'Count among the top 25 other callers that were created by a create_account operation from one of the applicant wallets; null when unchecked or on Horizon failure.',
} as const;

export interface InvocationRow {
  sourceAccount: string;
}

export interface CallerBreakdown {
  applicantWallets: { invocations: number; accounts: number };
  others: { invocations: number; accounts: number };
}

export interface ActivityCallers extends CallerBreakdown {
  othersFundedByApplicant: number | null;
}

export function splitCallerTraffic(
  rows: readonly InvocationRow[],
  applicantWallets: readonly string[],
): CallerBreakdown {
  const walletSet = new Set(applicantWallets);
  let applicantInvocations = 0;
  const applicantAccounts = new Set<string>();
  let otherInvocations = 0;
  const otherAccounts = new Set<string>();

  for (const row of rows) {
    if (walletSet.has(row.sourceAccount)) {
      applicantInvocations++;
      applicantAccounts.add(row.sourceAccount);
    } else {
      otherInvocations++;
      otherAccounts.add(row.sourceAccount);
    }
  }

  return {
    applicantWallets: { invocations: applicantInvocations, accounts: applicantAccounts.size },
    others: { invocations: otherInvocations, accounts: otherAccounts.size },
  };
}

/**
 * Wraps an account-creator lookup (`create_account` funder) in a bounded
 * 24-hour in-memory cache so repeated evidence queries do not re-hit Horizon.
 */
export function createCachedAccountCreator(
  getCreator: (account: string) => Promise<string | null>,
  options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {},
): (account: string) => Promise<string | null> {
  const ttlMs = options.ttlMs ?? FUNDING_CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? 1_000;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { until: number; creator: string | null }>();

  return async (account: string): Promise<string | null> => {
    const ts = now();
    const hit = cache.get(account);
    if (hit && ts < hit.until) return hit.creator;
    const creator = await getCreator(account);
    cache.delete(account);
    cache.set(account, { until: ts + ttlMs, creator });
    while (cache.size > maxEntries) cache.delete(cache.keys().next().value as string);
    return creator;
  };
}

export async function countOthersFundedByApplicant(
  rows: readonly InvocationRow[],
  applicantWallets: readonly string[],
  deps: {
    getCreator: (account: string) => Promise<string | null>;
    maxChecks?: number;
  },
): Promise<number | null> {
  const walletSet = new Set(applicantWallets);
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (walletSet.has(row.sourceAccount)) continue;
    counts.set(row.sourceAccount, (counts.get(row.sourceAccount) ?? 0) + 1);
  }

  const maxChecks = deps.maxChecks ?? MAX_FUNDING_CHECKS;
  const topOthers = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxChecks)
    .map(([acct]) => acct);

  if (topOthers.length === 0) return 0;

  let funded = 0;
  for (const acct of topOthers) {
    try {
      const creator = await deps.getCreator(acct);
      if (creator && walletSet.has(creator)) funded++;
    } catch {
      // Never return 0 when Horizon fails or cannot be checked.
      return null;
    }
  }
  return funded;
}

export async function buildActivityCallers(
  rows: readonly InvocationRow[],
  applicantWallets: readonly string[],
  deps: {
    getCreator?: (account: string) => Promise<string | null>;
    maxChecks?: number;
  } = {},
): Promise<ActivityCallers> {
  const split = splitCallerTraffic(rows, applicantWallets);
  const othersFundedByApplicant = deps.getCreator
    ? await countOthersFundedByApplicant(rows, applicantWallets, {
        getCreator: deps.getCreator,
        maxChecks: deps.maxChecks,
      })
    : null;
  return { ...split, othersFundedByApplicant };
}
