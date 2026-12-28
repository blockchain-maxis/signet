'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { STELLAR_NETWORK_NAME } from '../../../lib/network';
import { describeNotFound } from '../../../lib/verify/page-state';

/** The 404 for a contract the network does not have, and for a malformed URL (#1167). */
export default function VerifyNotFound() {
  const params = useParams<{ address?: string }>();

  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-[#0a0908] px-6 text-center text-[#f5f2ed]">
      <p
        className="mb-3 text-xs uppercase tracking-widest text-[#e05a4b]"
        style={{ fontFamily: 'var(--font-mono)' }}
      >
        404
      </p>
      <h1 className="max-w-2xl text-3xl font-semibold tracking-tight">
        {describeNotFound(params?.address, STELLAR_NETWORK_NAME)}
      </h1>
      <Link
        href="/verify"
        className="mt-8 inline-flex min-h-11 items-center text-sm underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#e05a4b]"
      >
        Check another contract
      </Link>
    </main>
  );
}
