import Link from 'next/link';
import { NotFoundMessage } from './not-found-message';

export default function NotFound() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-[#0a0908] px-6 text-center text-[#f5f4ee]">
      <p
        className="mb-3 text-[11px] uppercase tracking-[0.26em] text-[var(--text-accent)]"
        style={{ fontFamily: 'var(--font-mono)' }}
      >
        404
      </p>
      <NotFoundMessage />
      <p className="mt-8 text-sm text-[#8a8779]">
        Looking for a contract?{' '}
        <Link
          href="/verify"
          className="text-[#f5f4ee] underline decoration-[#8b1a1a] underline-offset-4 transition-colors hover:decoration-[#f5f4ee]"
        >
          Check it here →
        </Link>
      </p>
      <Link
        href="/"
        className="mt-8 text-[11px] uppercase tracking-[0.22em] text-[var(--text-accent)] transition-colors hover:text-[var(--text-accent)]"
        style={{ fontFamily: 'var(--font-mono)' }}
      >
        ← Back to Signet
      </Link>
    </main>
  );
}
