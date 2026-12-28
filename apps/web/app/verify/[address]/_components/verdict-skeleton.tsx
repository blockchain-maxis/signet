const BAR = 'block bg-[#1f1d19] motion-safe:animate-pulse';

/** Stands in for the verdict while the attestations are read (#1167). */
export function VerdictSkeleton() {
  return (
    <div aria-busy="true" data-testid="verdict-skeleton">
      <span role="status" className="sr-only">
        Loading the verification data
      </span>
      <div aria-hidden="true">
        <span className={`${BAR} h-4 w-40`} />
        <span className={`${BAR} mt-6 h-9 w-full max-w-2xl`} />
        <span className={`${BAR} mt-6 h-4 w-full max-w-xl`} />
        <span className={`${BAR} mt-3 h-4 w-2/3 max-w-lg`} />
        <span className={`${BAR} mt-10 h-14 w-full max-w-2xl`} />
      </div>
    </div>
  );
}
