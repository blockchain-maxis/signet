'use client';

import { useEffect, useState } from 'react';
import { RETRY_BUTTON_CLASS } from '../../../lib/contract-error';

const MONO = { fontFamily: 'var(--font-mono)' } as const;

/**
 * The verification data could not be read (#1167): the RPC, the registry or a
 * loader failed or timed out. Reached both before the page streams and from
 * inside its `<Suspense>`, and in either case it replaces the whole page, so no
 * part of a verdict is left on screen.
 */
export default function VerifyError({ error }: { error: Error & { digest?: string } }) {
  // Set after mount: the server's clock and the reader's would not match.
  const [at, setAt] = useState<Date | null>(null);

  useEffect(() => {
    setAt(new Date());
    // The message is redacted on the client; the digest finds it in the server log.
    console.error('[signet] verdict route error', error.digest);
  }, [error]);

  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-[#0a0908] px-6 text-center text-[#f5f2ed]">
      <div role="alert" data-testid="verify-unavailable">
        <h1 className="text-3xl font-semibold tracking-tight">Verification data unavailable</h1>
        <p className="mx-auto mt-4 max-w-md text-base text-[#c8c2b9]">
          Signet couldn&apos;t reach the verification data just now. This is not a verdict.
        </p>
      </div>
      <p className="mt-3 min-h-4 text-xs text-[#a69f95]" style={MONO}>
        {at ? <time dateTime={at.toISOString()}>{at.toLocaleString()}</time> : null}
        {error.digest ? ` · ref ${error.digest}` : null}
      </p>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className={RETRY_BUTTON_CLASS}
        style={MONO}
      >
        Retry
      </button>
    </main>
  );
}
