'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { isReservedHandle } from '@signet/types';
import { matchProfileHandle } from '@/lib/profile-path';

/**
 * The part of the 404 page that depends on the URL. Only this is client code:
 * the global not-found page is in every route's first-load JS, so its static
 * markup stays on the server (`app/not-found.tsx`).
 */
export function NotFoundMessage() {
  const pathname = usePathname();
  const handle = matchProfileHandle(pathname);
  // A reserved handle parses as a path but `claim` would reject it on-chain,
  // so it must never be advertised as available.
  const reserved = handle !== null && isReservedHandle(handle);
  const claimable = handle !== null && !reserved;

  return (
    <>
      <h1
        className="text-4xl font-bold tracking-[-0.025em]"
        style={{ fontFamily: 'var(--font-display)' }}
      >
        {reserved
          ? `@${handle} is reserved`
          : claimable
            ? `@${handle} hasn't been claimed`
            : 'Not found'}
      </h1>
      <p className="mt-4 max-w-xs text-sm text-[#8a8779]">
        {reserved
          ? 'This name is reserved for a Signet route, so it can’t be claimed.'
          : claimable
            ? 'This handle is available. Claim it and start building your on-chain record.'
            : "That page or handle doesn't exist."}
      </p>
      {claimable && (
        <Link
          href="/#claim"
          className="mt-8 border border-[#8b1a1a] px-6 py-3 text-[11px] uppercase tracking-[0.22em] text-[#f5f4ee] transition-colors hover:bg-[#8b1a1a]"
          style={{ fontFamily: 'var(--font-mono)' }}
        >
          Claim @{handle} →
        </Link>
      )}
    </>
  );
}
