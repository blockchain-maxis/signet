import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { lookupWallet } from '../../lib/server/registry-read';
import { parseVerifyInput } from '../../lib/verify/parse-input';
import { SiteFooter } from '../p/[handle]/_components/site-footer';
import { SiteNav } from '../p/[handle]/_components/site-nav';

export const dynamic = 'force-dynamic';

/** Live contracts with a signed result, one per outcome a visitor can meet. */
const VERIFY_EXAMPLES: ReadonlyArray<{ label: string; value: string }> = [
  {
    label: 'Blend lending pool',
    value: 'CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD',
  },
  {
    label: 'Reflector price feed',
    value: 'CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN',
  },
  {
    label: 'No source information',
    value: 'CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN',
  },
];

type SearchParams = Promise<{ q?: string | string[] }>;

export async function generateMetadata({
  searchParams,
}: {
  searchParams: SearchParams;
}): Promise<Metadata> {
  const sp = await searchParams;
  const raw = Array.isArray(sp.q) ? sp.q[0] : sp.q;
  const hasQuery = Boolean(raw && raw.trim());
  return {
    title: 'Verify a contract · Signet',
    description:
      'Paste a Stellar contract ID, WASM hash, or explorer link to check its verification status.',
    ...(hasQuery ? { robots: { index: false, follow: true } } : {}),
  };
}

export default async function VerifyPastePage({ searchParams }: { searchParams: SearchParams }) {
  const sp = await searchParams;
  const raw = (Array.isArray(sp.q) ? sp.q[0] : sp.q) ?? '';
  const hasQuery = raw.length > 0;

  let errorMessage: string | null = null;
  let boundHandle: string | null = null;

  if (hasQuery) {
    const parsed = parseVerifyInput(raw);
    if (parsed.kind === 'contract' || parsed.kind === 'wasm_hash') {
      redirect(`/verify/${parsed.value}`);
    }
    if (parsed.kind === 'wallet') {
      errorMessage = "That's a wallet, not a contract.";
      boundHandle = await lookupWallet(parsed.value);
    } else if (parsed.kind === 'invalid') {
      errorMessage = parsed.message;
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-[#0a0908] text-[#f5f2ed]">
      <SiteNav />
      <main className="flex-1 px-6 py-20">
        <div className="mx-auto max-w-2xl space-y-6">
          <h1 className="text-3xl font-semibold tracking-tight">Paste a Stellar contract</h1>
          <p className="text-base text-[#c8c2b9]">
            Enter a contract ID (`C…`), a 64-character WASM hash, or a Stellar Expert link.
          </p>

          <form method="GET" action="/verify" className="space-y-3" noValidate>
            <label
              htmlFor="verify-input"
              className="block font-mono text-xs uppercase tracking-widest text-[#a69f95]"
            >
              Contract ID, WASM hash, or link
            </label>
            <div className="flex gap-3">
              <input
                id="verify-input"
                name="q"
                type="text"
                defaultValue={raw}
                placeholder="C… or 64-hex hash or explorer URL"
                // Focus reads the field's name and the error it is described by, so the
                // error is announced on a full page load, where an alert is not.
                autoFocus={errorMessage !== null}
                aria-invalid={errorMessage ? true : undefined}
                aria-describedby={errorMessage ? 'verify-error' : undefined}
                className="min-w-0 flex-1 rounded border border-[#3a3632] bg-[#141210] px-4 py-3 font-mono text-sm text-[#f5f2ed]"
              />
              <button
                type="submit"
                className="min-h-11 rounded bg-[#f5f2ed] px-5 py-3 text-sm font-medium text-[#0a0908]"
              >
                Check
              </button>
            </div>
            {errorMessage ? (
              <p id="verify-error" role="alert" className="text-sm text-[#f59e0b]">
                {errorMessage}{' '}
                {boundHandle ? (
                  <Link
                    href={`/p/${boundHandle}`}
                    className="inline-flex min-h-11 min-w-11 items-center underline"
                  >
                    View @{boundHandle}
                  </Link>
                ) : null}
              </p>
            ) : null}
          </form>

          {VERIFY_EXAMPLES.length > 0 ? (
            <section className="space-y-2 pt-4">
              <h2 className="font-mono text-xs uppercase tracking-widest text-[#a69f95]">
                Try one
              </h2>
              <ul className="space-y-1">
                {VERIFY_EXAMPLES.map((ex) => (
                  <li key={ex.value}>
                    <Link
                      href={`/verify/${ex.value}`}
                      className="inline-flex min-h-11 items-center font-mono text-xs underline"
                    >
                      {ex.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      </main>
      <SiteFooter />
    </div>
  );
}
