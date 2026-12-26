import { SignetMonogram } from '../../../(marketing)/components/signet-monogram';

/**
 * Top navigation shared by the profile page, the contract sub-route (#445) and
 * the `/handles` directory.
 *
 * Below `md` only "Check a contract" is kept from the middle links (#1122). The
 * tighter padding and tracking there, and the wordmark hidden on the narrowest
 * phones, are what let it fit beside "Claim yours" on one line.
 */
export function SiteNav() {
  return (
    <nav className="relative z-40 flex items-center justify-between border-b border-[#1f1d19] px-5 py-3 md:px-14">
      <a href="/" className="flex min-h-11 min-w-11 items-center gap-3">
        <SignetMonogram className="h-5 w-5 text-[#f5f4ee]" />
        <span className="text-[14px] font-medium tracking-tight max-[359px]:sr-only">Signet</span>
      </a>
      <div
        className="flex gap-8 whitespace-nowrap text-[11px] uppercase tracking-[0.1em] text-[#8a8779] md:tracking-[0.22em]"
        style={{ fontFamily: 'var(--font-mono)' }}
      >
        <a
          href="/"
          className="hidden min-h-11 items-center transition-colors hover:text-[#f5f4ee] md:inline-flex"
        >
          Home
        </a>
        <a
          href="/how-it-works"
          className="hidden min-h-11 items-center transition-colors hover:text-[#f5f4ee] md:inline-flex"
        >
          How it works
        </a>
        <a
          href="/verify"
          className="inline-flex min-h-11 items-center transition-colors hover:text-[#f5f4ee]"
        >
          Check a contract
        </a>
      </div>
      <a
        href="/#claim"
        className="inline-flex min-h-11 items-center whitespace-nowrap text-[11px] uppercase tracking-[0.1em] text-[#f5f4ee] md:tracking-[0.22em]"
        style={{ fontFamily: 'var(--font-mono)' }}
      >
        <span className="border-b border-[#8b1a1a] pb-1">Claim yours</span>
        <span className="ml-1.5 text-[#e05a4b]" aria-hidden="true">
          →
        </span>
      </a>
    </nav>
  );
}
