import { SignetMonogram } from '../(marketing)/components/signet-monogram';
import { listDirectory } from '@/lib/directory';
import { directoryEmptyState } from '@/lib/directory-copy';

export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; q?: string }>;
}) {
  const { q } = await searchParams;
  const hasQuery = typeof q === 'string' && q.trim().length > 0;
  return {
    title: 'Handles · Signet',
    description: 'Every handle recorded on the Signet Identity Registry.',
    openGraph: {
      title: 'Handles · Signet',
      description: 'Every handle recorded on the Signet Identity Registry.',
    },
    ...(hasQuery ? { robots: { index: false } } : {}),
  };
}

const PAGE_SIZE = 24;

function truncateWallet(wallet: string): string {
  if (wallet.length <= 14) return wallet;
  return `${wallet.slice(0, 6)}...${wallet.slice(-4)}`;
}

export default async function HandlesPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; q?: string }>;
}) {
  const { page: pageParam, q: qParam } = await searchParams;
  const requestedPage = Number(pageParam ?? '1');
  const page = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const q = (qParam ?? '').trim();

  const {
    registryConfigured,
    entries,
    boundTotal,
    source,
    totalCandidates,
    unconfirmedOnPage,
    totalPages,
    page: currentPage,
  } = await listDirectory({ page, pageSize: PAGE_SIZE, q });

  // Only handles the contract confirmed just now may be presented as bound.
  // Archived ones follow, labelled: their entry expired and can be restored from
  // the profile. Any other candidate that does not resolve is stale and is not
  // shown.
  const bound = entries.filter((e) => e.bound);
  const archived = entries.filter((e) => e.archived);
  const pageEntries = [...bound, ...archived];

  // `boundTotal` is null when the registry could not be read at all. Saying
  // "0 handles" there would assert an on-chain fact we never observed. And when
  // it IS readable, it is the registry's own counter — an upper bound, not the
  // number "currently bound": a binding that lapses from storage unaccessed is
  // never subtracted, so the counter can only drift upward. "Recorded" is the
  // claim the page can actually stand behind.
  const caption = !registryConfigured
    ? 'No Identity Registry is configured for this deployment, so there are no handles to list.'
    : boundTotal === null
      ? 'The Identity Registry could not be read just now, so no on-chain bindings can be shown.'
      : `${boundTotal} handle${boundTotal === 1 ? '' : 's'} recorded by the Identity Registry.`;

  // The count comes from the contract's counter; what the list can contain
  // depends on which source discovered it. Read from the indexer's database,
  // nothing ages out — a shortfall means the counter drifted upward over a
  // lapsed binding, or the indexer has not caught up yet. Read from the event
  // stream alone, a public RPC only serves roughly the last 11 hours, so
  // everything claimed before that is invisible and the shortfall grows
  // without limit as the registry ages. The copy must not collapse those into
  // one sentence, and must not report "nobody has claimed a handle" over a
  // registry whose counter says otherwise.
  const unlisted = boundTotal === null || q ? 0 : Math.max(0, boundTotal - totalCandidates);
  const windowed = source === 'events';
  const shortfallReason = windowed
    ? "claimed before the registry's event window, or lapsed from storage without the counter noticing"
    : 'not yet synced by the indexer, or lapsed from storage without the counter noticing';
  const emptyState = directoryEmptyState({
    registryConfigured,
    boundTotal,
    source,
    totalCandidates,
    totalPages,
    q,
    archivedOnPage: archived.length,
  });

  const pageHref = (p: number) => {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    params.set('page', String(p));
    return `/handles?${params.toString()}`;
  };

  return (
    <div className="relative min-h-screen bg-[#0a0908] text-[#f5f4ee]">
      <nav className="flex items-center justify-between border-b border-[#1f1d19] px-8 py-6 md:px-14">
        <a href="/" className="flex items-center gap-3">
          <SignetMonogram className="h-5 w-5 text-[#f5f4ee]" />
          <span className="text-[14px] font-medium tracking-tight">Signet</span>
        </a>
        <div
          className="hidden gap-8 text-[11px] uppercase tracking-[0.22em] text-[#8a8779] md:flex"
          style={{ fontFamily: 'var(--font-mono)' }}
        >
          <a href="/" className="transition-colors hover:text-[#f5f4ee]">
            Home
          </a>
          <a href="/how-it-works" className="transition-colors hover:text-[#f5f4ee]">
            How it works
          </a>
        </div>
        <a
          href="/#claim"
          className="text-[11px] uppercase tracking-[0.22em] text-[#f5f4ee]"
          style={{ fontFamily: 'var(--font-mono)' }}
        >
          <span className="border-b border-[#8b1a1a] pb-1">Claim yours</span>
          <span className="ml-1.5 text-[#8b1a1a]">→</span>
        </a>
      </nav>

      <header className="border-b border-[#1f1d19] px-8 py-16 md:px-14 md:py-20">
        <div className="max-w-5xl">
          <div
            className="text-[11px] uppercase tracking-[0.26em] text-[var(--text-muted)]"
            style={{ fontFamily: 'var(--font-mono)' }}
          >
            Directory
          </div>
          <h1
            className="mt-5 text-[48px] font-bold leading-[0.96] tracking-[-0.025em] text-[#f5f4ee] md:text-[72px]"
            style={{ fontFamily: 'var(--font-display)' }}
          >
            Handles
          </h1>
          <p className="mt-5 max-w-[560px] text-[16px] leading-[1.6] text-[#8a8779]">{caption}</p>
        </div>
      </header>

      <div className="mx-auto max-w-5xl px-8 py-16 md:px-14">
        <form method="GET" action="/handles" className="mb-8 flex flex-wrap items-center gap-3">
          <label
            htmlFor="q"
            className="text-[11px] uppercase tracking-[0.22em] text-[#8a8779]"
            style={{ fontFamily: 'var(--font-mono)' }}
          >
            Search handles
          </label>
          <input
            id="q"
            name="q"
            type="search"
            defaultValue={q}
            placeholder="Search handles..."
            className="min-w-[240px] flex-1 border border-[#1f1d19] bg-[#0e0d0b] px-4 py-2 text-[14px] text-[#f5f4ee] placeholder-[#8a8779] focus:border-[#8b1a1a] focus:outline-none"
            style={{ fontFamily: 'var(--font-mono)' }}
          />
          <button
            type="submit"
            className="border border-[#1f1d19] bg-[#1a1816] px-4 py-2 text-[11px] uppercase tracking-[0.22em] text-[#f5f4ee] transition-colors hover:border-[#8b1a1a] hover:bg-[#8b1a1a]"
            style={{ fontFamily: 'var(--font-mono)' }}
          >
            Search
          </button>
        </form>

        {pageEntries.length === 0 ? (
          <div className="border border-[#1f1d19] px-6 py-10 text-center">
            <p className="mx-auto max-w-[460px] text-[14px] leading-[1.7] text-[#8a8779]">
              {emptyState.message}
            </p>
            {unconfirmedOnPage > 0 && (
              <p className="mt-2 text-[12px] leading-[1.7] text-[var(--text-muted)]">
                {unconfirmedOnPage} candidate{unconfirmedOnPage === 1 ? '' : 's'} on this page could
                not be confirmed on-chain.
              </p>
            )}
            {emptyState.invite && (
              <a
                href="/#claim"
                className="mt-4 inline-block text-[10px] uppercase tracking-[0.22em] text-[var(--text-accent)] transition-colors hover:text-[var(--text-accent)]"
                style={{ fontFamily: 'var(--font-mono)' }}
              >
                Be the first ↗
              </a>
            )}
          </div>
        ) : (
          <>
            {bound.length === 0 && (
              <p className="mb-6 max-w-[560px] text-[14px] leading-[1.7] text-[#8a8779]">
                {emptyState.message}
              </p>
            )}
            <div className="grid grid-cols-1 gap-px border border-[#1f1d19] bg-[#1f1d19] sm:grid-cols-2">
              {pageEntries.map(({ handle, wallet, archived: isArchived }) => (
                <a
                  key={handle}
                  href={`/p/${handle}`}
                  className="flex items-center justify-between gap-4 bg-[#0a0908] px-5 py-4 transition-colors hover:bg-[#0e0d0b]"
                >
                  <span
                    className="text-[14px] font-medium text-[#f5f4ee]"
                    style={{ fontFamily: 'var(--font-mono)' }}
                  >
                    @{handle}
                  </span>
                  {isArchived && (
                    <span
                      className="text-[11px] text-[var(--text-muted)]"
                      style={{ fontFamily: 'var(--font-mono)' }}
                    >
                      archived
                    </span>
                  )}
                  {wallet && (
                    <span
                      className="text-[11px] text-[var(--text-muted)]"
                      style={{ fontFamily: 'var(--font-mono)' }}
                      title={wallet}
                    >
                      {truncateWallet(wallet)}
                    </span>
                  )}
                </a>
              ))}
            </div>

            {unconfirmedOnPage > 0 && (
              <p className="mt-4 text-[12px] leading-[1.7] text-[var(--text-muted)]">
                {unconfirmedOnPage} candidate{unconfirmedOnPage === 1 ? '' : 's'} on this page could
                not be confirmed on-chain.
              </p>
            )}

            {unlisted > 0 && (
              <p className="mt-4 text-[12px] leading-[1.7] text-[var(--text-muted)]">
                The registry&apos;s counter records {unlisted} further binding
                {unlisted === 1 ? '' : 's'} not verifiable here — {shortfallReason}. Resolve a
                handle directly to confirm {unlisted === 1 ? 'it' : 'one'}.
              </p>
            )}

            {totalPages > 1 && (
              <div
                className="mt-8 flex items-center justify-between text-[11px] uppercase tracking-[0.22em] text-[#8a8779]"
                style={{ fontFamily: 'var(--font-mono)' }}
              >
                {currentPage > 1 ? (
                  <a href={pageHref(currentPage - 1)} className="hover:text-[#f5f4ee]">
                    ← Previous
                  </a>
                ) : (
                  <span className="text-[var(--text-faint)]">← Previous</span>
                )}
                <span>
                  Page {currentPage} of {totalPages}
                </span>
                {currentPage < totalPages ? (
                  <a href={pageHref(currentPage + 1)} className="hover:text-[#f5f4ee]">
                    Next →
                  </a>
                ) : (
                  <span className="text-[var(--text-faint)]">Next →</span>
                )}
              </div>
            )}
          </>
        )}
      </div>

      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-[#1f1d19] px-8 py-4 md:px-14">
        <div
          className="text-[10px] uppercase tracking-[0.22em] text-[var(--text-faint)]"
          style={{ fontFamily: 'var(--font-mono)' }}
        >
          Stellar Community Fund · 2026
        </div>
      </footer>
    </div>
  );
}
