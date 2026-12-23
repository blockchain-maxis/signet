/**
 * Sends a submission to a running verifier's `POST /submissions` (#1153).
 * The token comes from `VERIFIER_SUBMIT_TOKEN`, as on the server, and is never
 * printed.
 */

import type { Submission } from './tiers/out-of-band';

export async function sendSubmission(
  opts: { server: string; token: string | undefined; submission: Submission },
  fetchImpl: typeof fetch = fetch,
): Promise<{ id: string; state: string }> {
  if (!opts.token) throw new Error("Set VERIFIER_SUBMIT_TOKEN to the verifier's submit token.");
  const res = await fetchImpl(new URL('/submissions', opts.server), {
    method: 'POST',
    headers: { authorization: `Bearer ${opts.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(opts.submission),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => ({}))) as {
    id?: string;
    state?: string;
    error?: string;
    problems?: string[];
  };
  if (res.status !== 202 || !body.id) {
    const detail = body.problems?.join('; ') ?? body.error ?? 'no detail';
    throw new Error(`The verifier refused the submission (${res.status}): ${detail}`);
  }
  return { id: body.id, state: body.state ?? 'queued' };
}
