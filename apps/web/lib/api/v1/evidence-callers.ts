/**
 * Applicant-vs-other caller breakdown for `/api/v1/evidence` (#1188).
 *
 * DRAFT NOTE: Depends on #1172 (Draft PR #1297) and #1179 (OpenAPI schema).
 * Reports objective counts only — never a threshold or "suspicious" flag.
 */

export const MAX_FUNDING_CHECKS = 25;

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
