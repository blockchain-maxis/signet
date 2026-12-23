/** Results published without an on-chain signature. Shown apart from signed ones, and quieter. */
export interface UnsignedResult {
  verifier: string;
  verdict: string;
  method: string;
}

export function UnsignedResults({
  results,
  failedVerifiers = [],
}: {
  results: UnsignedResult[];
  failedVerifiers?: string[];
}) {
  if (results.length === 0 && failedVerifiers.length === 0) return null;
  return (
    <section aria-labelledby="unsigned-heading" className="mt-6">
      {results.length > 0 && (
        <>
          <h3 id="unsigned-heading" className="text-sm font-medium">
            Reported, unsigned
          </h3>
          <p className="mt-1 max-w-prose text-sm opacity-70">
            These results were published without a signature on-chain, so they can&apos;t be checked
            back to the verifier.
          </p>
          <ul className="mt-3 space-y-2">
            {results.map((result) => (
              <li
                key={`${result.verifier}:${result.method}`}
                className="flex flex-wrap gap-x-3 rounded border border-dashed px-3 py-2 text-sm opacity-70"
              >
                <span>{result.verifier}</span>
                <span>{result.method}</span>
                <span>{result.verdict}</span>
                <span className="ml-auto">unsigned</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {failedVerifiers.length > 0 && (
        <p className="mt-3 text-sm opacity-70">Did not answer: {failedVerifiers.join(', ')}.</p>
      )}
    </section>
  );
}
