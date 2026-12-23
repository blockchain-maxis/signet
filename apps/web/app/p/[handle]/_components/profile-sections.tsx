/**
 * The slow sections of `/p/{handle}` (#1119). The page resolves the profile,
 * sends the header and the wallet, and renders each of these inside its own
 * `<Suspense>`, so they stream in as their reads land. Each skeleton has the
 * shape of its section, so the page does not jump when the real one arrives.
 */
import type { ReactNode } from 'react';
import { SectionLabel } from './section-label';
import OperationsList from '../operations-list';
import { formatCount, formatStatsWindow, type ProfileStatsResult } from '@/lib/profiles';
import type { ProfileContractsData, ProfileOperationsData } from '@/lib/profile-page';
import { STELLAR_EXPLORER } from '@/lib/network';
import { formatDate } from '@/lib/format-date';
import { CLI_LINK_COMMAND } from '@/lib/cli-command';
import { verifyHref } from '@/lib/contract-header';

export function truncate(str: string, head: number, tail: number): string {
  if (str.length <= head + tail + 3) return str;
  return `${str.slice(0, head)}...${str.slice(-tail)}`;
}

const mono = { fontFamily: 'var(--font-mono)' };
const display = { fontFamily: 'var(--font-display)' };
const bar = 'block animate-pulse bg-[#15130f]';

/** What the activity sections and the verification note derive from the reads. */
function activityFacts(ops: ProfileOperationsData, stats: ProfileStatsResult) {
  // The stats can outrun the capped operation list: database aggregates are
  // exact for their represented scope even when the list below stops at a cap.
  // When that scope is retention-bounded, the UI labels the window explicitly.
  const statsTruncated = ops.truncated && !stats.exact;
  const statsWindow = formatStatsWindow(stats.retentionWindowDays);
  return { statsTruncated, statsWindow };
}

// --- Deployed contracts ------------------------------------------------------

/** Deployed contracts — summary list only, no interface detail (#455). */
export async function DeployedContracts({
  handle,
  data,
}: {
  handle: string;
  data: Promise<ProfileContractsData>;
}) {
  const { contracts, contractsTruncated, contractsCap, multiWallet } = await data;
  return (
    <section className="mb-16">
      <SectionLabel>
        Deployed contracts
        <span className="ml-1 text-[var(--text-muted)]">
          {contracts.length === 0
            ? '· none found'
            : contractsTruncated
              ? `· ${contracts.length} shown · partial record`
              : `· ${contracts.length} indexed`}
        </span>
      </SectionLabel>

      {contracts.length === 0 ? (
        <div className="mt-6 border border-[#1f1d19] bg-[#0e0d0b] px-5 py-6">
          <p className="text-[13px] leading-[1.7] text-[#b8b5a8]" style={mono}>
            No contracts are recorded for this profile&apos;s wallets yet.
          </p>
          <p className="mt-2 text-[12px] leading-[1.6] text-[var(--text-muted)]" style={mono}>
            The wallet that claimed this handle is rarely the key used with{' '}
            <code className="text-[#8a8779]">stellar contract deploy</code>. Link your deploy wallet
            from the CLI to attribute its contracts:
          </p>
          <code
            className="mt-4 block max-w-fit bg-[#0a0908] px-4 py-2.5 text-[12px] text-[#f5f4ee] border border-[#1f1d19]"
            style={mono}
          >
            {CLI_LINK_COMMAND}
          </code>
        </div>
      ) : (
        <div className="mt-6 border border-[#1f1d19]">
          <div
            className="grid grid-cols-[1fr_auto] gap-4 border-b border-[#1f1d19] px-5 py-3 text-[9px] uppercase tracking-[0.22em] text-[var(--text-muted)]"
            style={mono}
          >
            <span>Contract</span>
            <span>Deployed</span>
          </div>
          {contracts.map((c, i) => (
            // Two sibling links, never nested (#1169). The address link's ::after
            // covers the row, so the whole row still opens the contract page,
            // and "check source" sits above it. Tab order: address, then check source.
            <div
              key={c.address}
              data-testid="profile-contract-row"
              className={`group relative grid grid-cols-[1fr_auto] items-start gap-4 px-5 py-4 transition-colors hover:bg-[#0e0d0b] ${
                i < contracts.length - 1 ? 'border-b border-[#1f1d19]' : ''
              }`}
            >
              <div className="min-w-0">
                <a
                  href={`/p/${handle}/contract/${c.address}`}
                  title={c.address}
                  className="block font-medium text-[13px] text-[#b8b5a8] transition-colors group-hover:text-[#f5f4ee] after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-[#e05a4b]"
                  style={mono}
                >
                  {truncate(c.address, 8, 6)}
                </a>
                {multiWallet && (
                  <span className="block text-[11px] text-[var(--text-muted)] mt-1" style={mono}>
                    by {truncate(c.deployerPubkey, 8, 6)}
                  </span>
                )}
              </div>
              <div
                className="flex flex-col items-end text-[11px] text-[var(--text-muted)] whitespace-nowrap"
                style={mono}
              >
                <span>{formatDate(c.deployedAt)}</span>
                <a
                  href={verifyHref(c.address)}
                  aria-label={`Check source of ${truncate(c.address, 8, 6)}`}
                  className="relative z-10 inline-flex min-h-11 items-center text-[10px] uppercase tracking-[0.2em] text-[#e05a4b] transition-colors hover:text-[#f0806f] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#e05a4b] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0a0908]"
                >
                  check source
                </a>
              </div>
            </div>
          ))}
        </div>
      )}

      {contractsTruncated && (
        <div className="mt-6 border border-amber-900/60 bg-amber-950/20 px-5 py-4">
          <p className="text-[12px] leading-[1.7] text-amber-300" style={mono}>
            Partial record — this profile may have deployed more contracts than shown. Without an
            indexer, deployments are read straight from Horizon, which we page through only as far
            as the {contractsCap} most recent operations.
          </p>
        </div>
      )}
    </section>
  );
}

/** The contracts section's shape: its label, the table header and two rows. */
export function DeployedContractsSkeleton() {
  return (
    <section className="mb-16" aria-busy="true">
      <SectionLabel>Deployed contracts</SectionLabel>
      <div className="mt-6 border border-[#1f1d19]" role="status">
        <span className="sr-only">Loading deployed contracts</span>
        <div
          className="grid grid-cols-[1fr_auto] gap-4 border-b border-[#1f1d19] px-5 py-3 text-[9px] uppercase tracking-[0.22em] text-[var(--text-muted)]"
          style={mono}
          aria-hidden="true"
        >
          <span>Contract</span>
          <span>Deployed</span>
        </div>
        {[0, 1].map((i) => (
          <div
            key={i}
            className={`grid grid-cols-[1fr_auto] items-center gap-4 px-5 py-4 ${
              i === 0 ? 'border-b border-[#1f1d19]' : ''
            }`}
            aria-hidden="true"
          >
            <span className={`${bar} h-5 w-40`} />
            <span className={`${bar} h-4 w-24`} />
          </div>
        ))}
      </div>
    </section>
  );
}

// --- On-chain activity and the invocations list -------------------------------

/** The stats grid and the Soroban invocations list, which share one read. */
export async function OnChainActivity({
  handle,
  wallet,
  operations: operationsData,
  stats: statsData,
}: {
  handle: string;
  wallet: string;
  operations: Promise<ProfileOperationsData>;
  stats: Promise<ProfileStatsResult>;
}) {
  const [ops, stats] = await Promise.all([operationsData, statsData]);
  const { operations, total, truncated, cap } = ops;
  const { statsTruncated, statsWindow } = activityFacts(ops, stats);
  const historyWindowed = statsWindow !== null;
  const oldest = operations[operations.length - 1];
  const newest = operations[0];

  return (
    <>
      {/* Stats */}
      <section className="mb-16">
        <SectionLabel>
          On-chain activity
          {statsWindow ? <span className="text-[var(--text-muted)]">· {statsWindow}</span> : null}
        </SectionLabel>
        <StatsGrid
          cells={[
            {
              label: 'Soroban invocations',
              value: formatCount(stats.invocations, statsTruncated),
            },
            {
              label: 'Unique functions called',
              value: formatCount(stats.uniqueFunctions, statsTruncated),
            },
            {
              // Without the full history the earliest record we hold is not
              // the developer's first activity, so the label stops claiming it.
              // The first page alone (`total > operations.length`) is not the
              // full history either, even when the record behind it is complete.
              label:
                truncated || historyWindowed || total > operations.length
                  ? 'Earliest shown'
                  : 'First activity',
              value: oldest ? formatDate(oldest.created_at, { day: undefined }) : '—',
            },
            { label: 'Latest activity', value: newest ? formatDate(newest.created_at) : '—' },
          ]}
        />
        {statsWindow && (
          <p className="mt-3 text-[11px] leading-[1.7] text-[var(--text-muted)]" style={mono}>
            Statistics above cover the {statsWindow} retained by the indexer. Older operations age
            out of these totals as they are pruned.
          </p>
        )}
      </section>

      {/* Operations — paginated: first 25 rendered server-side */}
      <section className="mb-16">
        <SectionLabel>
          Soroban invocations
          <span className="ml-1 text-[var(--text-muted)]">
            {truncated ? `· ${total} shown · partial record` : `· ${total} indexed`}
          </span>
        </SectionLabel>

        {truncated && (
          <div className="mt-6 border border-amber-900/60 bg-amber-950/20 px-5 py-4">
            <p className="text-[12px] leading-[1.7] text-amber-300" style={mono}>
              Partial record — this account has more history than is shown. Without an indexer,
              activity is read straight from Horizon, which we page through only as far as the {cap}{' '}
              most recent operations.{' '}
              {statsTruncated
                ? 'Counts above are lower bounds, and older invocations are not listed.'
                : statsWindow
                  ? `The counts above are exact for the ${statsWindow} retention window, but older invocations are not listed.`
                  : 'The counts above are still exact — aggregated over the full indexed history — but older invocations are not listed.'}
            </p>
            <a
              href={`https://stellar.expert/explorer/${STELLAR_EXPLORER}/account/${wallet}`}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-3 inline-block text-[10px] uppercase tracking-[0.2em] text-amber-400 transition-colors hover:text-amber-200"
              style={mono}
            >
              Full history on Stellar Expert ↗
            </a>
          </div>
        )}

        <OperationsList
          handle={handle}
          initialOperations={operations}
          total={total}
          truncated={truncated}
          cap={cap}
        />
      </section>
    </>
  );
}

function StatsGrid({ cells }: { cells: { label: string; value: ReactNode }[] }) {
  return (
    <div className="mt-6 grid grid-cols-2 gap-px border border-[#1f1d19] bg-[#1f1d19] md:grid-cols-4">
      {cells.map(({ label, value }) => (
        <div key={label} className="flex flex-col justify-center bg-[#0a0908] px-6 py-6">
          <span
            className="text-[32px] font-bold leading-none tracking-[-0.025em] text-[#f5f4ee]"
            style={display}
          >
            {value}
          </span>
          <span
            className="mt-2 text-[9px] uppercase tracking-[0.22em] text-[var(--text-muted)]"
            style={mono}
          >
            {label}
          </span>
        </div>
      ))}
    </div>
  );
}

/**
 * The activity sections' shape: the same stats grid with bars for values (so
 * its height is exact), then the invocations label and three list rows.
 */
export function OnChainActivitySkeleton() {
  const value = <span className={`${bar} h-8 w-16`} />;
  return (
    <div aria-busy="true">
      <section className="mb-16" role="status">
        <span className="sr-only">Loading on-chain activity</span>
        <SectionLabel>On-chain activity</SectionLabel>
        <StatsGrid
          cells={[
            { label: 'Soroban invocations', value },
            { label: 'Unique functions called', value },
            { label: 'First activity', value },
            { label: 'Latest activity', value },
          ]}
        />
      </section>
      <section className="mb-16" aria-hidden="true">
        <SectionLabel>Soroban invocations</SectionLabel>
        <div className="mt-6 border border-[#1f1d19]">
          <div className="border-b border-[#1f1d19] px-5 py-3">
            <span className={`${bar} h-3 w-24`} />
          </div>
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              className={`flex items-start justify-between gap-4 px-5 py-4 ${
                i < 2 ? 'border-b border-[#1f1d19]' : ''
              }`}
            >
              <div className="min-w-0 flex-1">
                <span className={`${bar} h-5 w-48`} />
                <span className={`${bar} mt-1 h-4 w-32`} />
              </div>
              <span className={`${bar} h-4 w-20`} />
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

// --- The verification footer's note about a partial record --------------------

/**
 * The sentence the verification footer adds when the record is partial. It
 * needs the operations and stats, so it streams with them; the rest of the
 * footer is sent with the header.
 */
export async function PartialRecordNote({
  operations: operationsData,
  stats: statsData,
}: {
  operations: Promise<ProfileOperationsData>;
  stats: Promise<ProfileStatsResult>;
}) {
  const [ops, stats] = await Promise.all([operationsData, statsData]);
  if (!ops.truncated) return null;
  const { statsTruncated, statsWindow } = activityFacts(ops, stats);
  return (
    <>
      {' '}
      This particular record is <strong className="text-[#8a8779]">partial</strong>: it stops at the{' '}
      {ops.cap} most recent operations
      {statsTruncated
        ? ', so the counts above are lower bounds rather than totals.'
        : statsWindow
          ? `. The counts above are exact for the ${statsWindow} retention window.`
          : '. The counts above are aggregated over the whole indexed history, so they stay exact totals.'}
    </>
  );
}
