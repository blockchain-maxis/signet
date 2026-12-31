// SEP-55: checks that GitHub holds an attestation saying a workflow in `source_repo` produced these
// bytes. It proves only that (SEP-55, Security Concerns), and the verdict must say so.

export type Sep55Result =
  | { verdict: 'attested'; repo: string; attestations: number; bundles: unknown[] }
  | { verdict: 'unreproducible'; reason: 'no_sep55_meta' | 'no_attestation' }
  | { verdict: 'unknown'; reason: string };

export function repoFromMeta(sourceRepo: string | undefined): string | null {
  const match = /^(?:github:|https:\/\/github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
    sourceRepo ?? '',
  );
  return match ? match[1]! : null;
}

export async function checkSep55(
  wasmHash: string,
  meta: { source_repo?: string },
  { token, fetcher = fetch }: { token?: string; fetcher?: typeof fetch } = {},
): Promise<Sep55Result> {
  const repo = repoFromMeta(meta.source_repo);
  if (!repo) return { verdict: 'unreproducible', reason: 'no_sep55_meta' };
  if (!/^[0-9a-f]{64}$/.test(wasmHash)) throw new Error(`Invalid wasm hash: ${wasmHash}`);

  let response: Response;
  try {
    response = await fetcher(
      `https://api.github.com/repos/${repo}/attestations/sha256:${wasmHash}`,
      {
        headers: {
          accept: 'application/vnd.github+json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
  } catch (error) {
    return { verdict: 'unknown', reason: String(error) };
  }
  if (response.status === 404) return { verdict: 'unreproducible', reason: 'no_attestation' };
  // A rate limit or outage says nothing about the contract.
  if (!response.ok) return { verdict: 'unknown', reason: `GitHub answered ${response.status}` };
  const body = (await response.json()) as { attestations?: { bundle?: unknown }[] };
  const found = body.attestations ?? [];
  return found.length > 0
    ? {
        verdict: 'attested',
        repo,
        attestations: found.length,
        bundles: found.map((a) => a.bundle),
      }
    : { verdict: 'unreproducible', reason: 'no_attestation' };
}
