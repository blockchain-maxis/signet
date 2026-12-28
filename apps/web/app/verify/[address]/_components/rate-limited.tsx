import { SiteFooter } from '../../../p/[handle]/_components/site-footer';
import { SiteNav } from '../../../p/[handle]/_components/site-nav';

/** Over the `verifyPage` budget: says so, and nothing about the contract (#1167). */
export function RateLimited({ retryAfter }: { retryAfter: number }) {
  return (
    <div className="flex min-h-screen flex-col bg-[#0a0908] text-[#f5f2ed]">
      <SiteNav />
      <main className="flex-1 px-6 py-16">
        <div
          className="mx-auto max-w-5xl border-l-2 border-[#8b1a1a] pl-5"
          role="status"
          data-testid="verify-page-rate-limited"
        >
          <h1 className="text-3xl font-semibold tracking-tight">Too many requests</h1>
          <p className="mt-3 text-base text-[#c8c2b9]">
            Too many requests, retry in {retryAfter}s. This is not a verdict.
          </p>
        </div>
      </main>
      <SiteFooter />
    </div>
  );
}
