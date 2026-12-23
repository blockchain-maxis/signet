import { logger } from '../logger.js';

/**
 * Daily usage per contract (#1235): `ContractInvocation` rows rolled up into
 * one `ContractUsageDaily` row per UTC day, before the prune worker's
 * per-contract cap drops them.
 *
 * A day is always recomputed whole, from every row of that day still stored,
 * then merged with what was written before: counts and `lastLedger` keep the
 * larger value, `firstLedger` the smaller. Rows are only ever added or
 * pruned, never edited, so a full set of rows gives the same counts again and
 * the write is idempotent. A day whose oldest rows were pruned since its last
 * roll-up gives smaller counts, and the merge keeps the fuller ones instead of
 * undercounting.
 */

/** The `ContractInvocation` columns a day is computed from. */
export interface UsageInvocation {
  txHash: string;
  createdAt: Date;
  ledger: number;
  sourceAccount: string;
  successful: boolean;
}

/** One stored day, as `ContractUsageDaily` holds it. */
export interface UsageDay {
  /** 00:00 UTC of the day. */
  day: Date;
  invocations: number;
  failedInvocations: number;
  distinctSourceAccounts: number;
  firstLedger: number;
  lastLedger: number;
  partial: boolean;
}

export interface UsageGap {
  fromLedger: number;
  toLedger: number;
}

const USAGE_SELECT = {
  day: true,
  invocations: true,
  failedInvocations: true,
  distinctSourceAccounts: true,
  firstLedger: true,
  lastLedger: true,
  partial: true,
} as const;

export interface UsageStore {
  contractInvocation: {
    findMany: (args: {
      where: { contractId: string };
      select: {
        txHash: true;
        createdAt: true;
        ledger: true;
        sourceAccount: true;
        successful: true;
      };
    }) => Promise<UsageInvocation[]>;
  };
  contractInvocationGap: {
    findMany: (args: {
      where: { contractId: string };
      select: { fromLedger: true; toLedger: true };
    }) => Promise<UsageGap[]>;
  };
  contractUsageDaily: {
    findMany: (args: {
      where: { contractId: string };
      select: typeof USAGE_SELECT;
    }) => Promise<UsageDay[]>;
    upsert: (args: {
      where: { contractId_day: { contractId: string; day: Date } };
      create: UsageDay & { contractId: string };
      update: Omit<UsageDay, 'day'>;
    }) => Promise<unknown>;
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** 00:00 UTC of the day `at` falls on. */
export function utcDay(at: Date): Date {
  return new Date(Math.floor(at.getTime() / DAY_MS) * DAY_MS);
}

function sameDay(a: UsageDay, b: UsageDay): boolean {
  return (
    a.invocations === b.invocations &&
    a.failedInvocations === b.failedInvocations &&
    a.distinctSourceAccounts === b.distinctSourceAccounts &&
    a.firstLedger === b.firstLedger &&
    a.lastLedger === b.lastLedger &&
    a.partial === b.partial
  );
}

/**
 * The days to write: every day that still has rows, recomputed and merged with
 * `existing`, minus those that would not change. Pure, so the rules are tested
 * without a store.
 *
 * A day is `partial` (its counts are a lower bound) when:
 * - it is today, so it is not over;
 * - it is the contract's first captured day: capture began during it, or before
 *   it, so its start may be missing;
 * - a `ContractInvocationGap` may fall inside it. Ledgers do not map to days
 *   exactly, so a day's ledgers are taken to run from just after the previous
 *   captured day's last ledger to just before the next one's first. A gap
 *   between two days marks both.
 */
export function computeUsageDays(
  rows: UsageInvocation[],
  existing: UsageDay[],
  gaps: UsageGap[],
  now: Date,
): UsageDay[] {
  const fresh = new Map<
    number,
    { txs: Set<string>; failed: Set<string>; sources: Set<string>; first: number; last: number }
  >();
  for (const row of rows) {
    const key = utcDay(row.createdAt).getTime();
    let day = fresh.get(key);
    if (!day) {
      day = {
        txs: new Set(),
        failed: new Set(),
        sources: new Set(),
        first: row.ledger,
        last: row.ledger,
      };
      fresh.set(key, day);
    }
    day.txs.add(row.txHash);
    if (!row.successful) day.failed.add(row.txHash);
    day.sources.add(row.sourceAccount);
    day.first = Math.min(day.first, row.ledger);
    day.last = Math.max(day.last, row.ledger);
  }

  const stored = new Map(existing.map((d) => [utcDay(d.day).getTime(), d]));

  // Every known day, merged, so neighbours and the first day are known even
  // where a day's rows are gone.
  const merged = new Map<number, UsageDay>();
  for (const [key, d] of stored) merged.set(key, { ...d, day: new Date(key) });
  for (const [key, d] of fresh) {
    const old = stored.get(key);
    merged.set(key, {
      day: new Date(key),
      invocations: Math.max(d.txs.size, old?.invocations ?? 0),
      failedInvocations: Math.max(d.failed.size, old?.failedInvocations ?? 0),
      distinctSourceAccounts: Math.max(d.sources.size, old?.distinctSourceAccounts ?? 0),
      firstLedger: Math.min(d.first, old?.firstLedger ?? d.first),
      lastLedger: Math.max(d.last, old?.lastLedger ?? d.last),
      partial: false,
    });
  }

  const ordered = [...merged.keys()].sort((a, b) => a - b);
  const today = utcDay(now).getTime();
  const out: UsageDay[] = [];

  ordered.forEach((key, i) => {
    // Days with no rows left keep what was stored.
    if (!fresh.has(key)) return;
    const day = merged.get(key)!;
    const prev = i > 0 ? merged.get(ordered[i - 1]!)! : null;
    const next = i < ordered.length - 1 ? merged.get(ordered[i + 1]!)! : null;
    const low = prev ? prev.lastLedger + 1 : -Infinity;
    const high = next ? next.firstLedger - 1 : Infinity;
    const nearGap = gaps.some((g) => g.fromLedger <= high && g.toLedger >= low);

    day.partial = key >= today || i === 0 || nearGap;

    const old = stored.get(key);
    if (!old || !sameDay(old, day)) out.push(day);
  });

  return out;
}

/**
 * Rolls one contract's stored invocations up into its daily rows. Pass `rows`
 * when the caller already read them with the same columns. Returns the number
 * of days written.
 */
export async function rollUpContractUsage(
  store: UsageStore,
  contractId: string,
  now: Date,
  rows?: UsageInvocation[],
): Promise<number> {
  const [invocations, existing, gaps] = await Promise.all([
    rows ??
      store.contractInvocation.findMany({
        where: { contractId },
        select: {
          txHash: true,
          createdAt: true,
          ledger: true,
          sourceAccount: true,
          successful: true,
        },
      }),
    store.contractUsageDaily.findMany({ where: { contractId }, select: USAGE_SELECT }),
    store.contractInvocationGap.findMany({
      where: { contractId },
      select: { fromLedger: true, toLedger: true },
    }),
  ]);

  const days = computeUsageDays(invocations, existing, gaps, now);
  for (const { day, ...counts } of days) {
    await store.contractUsageDaily.upsert({
      where: { contractId_day: { contractId, day } },
      create: { contractId, day, ...counts },
      update: counts,
    });
  }
  if (days.length > 0) logger.debug({ contractId, days: days.length }, 'usage.rolledUp');
  return days.length;
}
