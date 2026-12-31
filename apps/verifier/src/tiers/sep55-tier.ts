/**
 * The SEP-55 tier as the worker runs it (#1147): GitHub's answer (#1145), then
 * the Sigstore signature on every bundle it returned (#1158).
 *
 * `Verified` needs one bundle whose signature, certificate, transparency log
 * entry, source repository and subject all check out. The commit comes from
 * that bundle's signed statement and from nowhere else.
 */

import type { TierOutcome } from '../outcome.js';
import { checkSep55, repoFromMeta } from './sep55.js';
import { verifySep55Signature, type Sep55SignatureEvidence } from './sep55-signature.js';

/** The tier could not reach a conclusion, so nothing is signed and the job retries. */
export interface Inconclusive {
  verdict: 'unknown';
  message: string;
}

export type Sep55TierOutcome =
  (TierOutcome & { signature?: Sep55SignatureEvidence }) | Inconclusive;

/** The commit a signed SLSA statement says was built from `repo`. */
export function commitFromBundle(bundle: unknown, repo: string): string | undefined {
  try {
    const { payload } = (bundle as { dsseEnvelope: { payload: string } }).dsseEnvelope;
    const statement = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as {
      predicate?: {
        buildDefinition?: {
          resolvedDependencies?: { uri?: string; digest?: { gitCommit?: string } }[];
        };
      };
    };
    const prefix = `git+https://github.com/${repo}@`.toLowerCase();
    const commit = statement.predicate?.buildDefinition?.resolvedDependencies?.find((d) =>
      d.uri?.toLowerCase().startsWith(prefix),
    )?.digest?.gitCommit;
    return commit && /^[0-9a-f]{40}$/.test(commit) ? commit : undefined;
  } catch {
    return undefined;
  }
}

/** Null when the wasm names no GitHub repository, so there is nothing to check. */
export async function runSep55Tier(
  wasmHash: string,
  sourceRepo: string | undefined,
  opts: { token?: string; fetcher?: typeof fetch; trustedRoot?: unknown } = {},
): Promise<Sep55TierOutcome | null> {
  const repo = repoFromMeta(sourceRepo);
  if (!repo) return null;

  const evidence = { sourceUri: `github:${repo}` };
  const answer = await checkSep55(wasmHash, { source_repo: sourceRepo }, opts);
  if (answer.verdict === 'unknown') return { verdict: 'unknown', message: answer.reason };
  if (answer.verdict === 'unreproducible') {
    return {
      method: 'Sep55Attestation',
      verdict: 'Unreproducible',
      slug: 'sep55_attestation_not_found',
      evidence,
    };
  }

  let unchecked: string | undefined;
  let invalid: Sep55SignatureEvidence | undefined;
  for (const bundle of answer.bundles) {
    const checked = verifySep55Signature(bundle, {
      repo,
      wasmHash,
      trustedRoot: opts.trustedRoot,
      // A signed verdict always rests on a checked signature, whatever the env says.
      requireSignature: true,
    });
    if (checked.verdict === 'Verified') {
      return {
        method: 'Sep55Attestation',
        verdict: 'Verified',
        evidence: {
          ...evidence,
          commit: commitFromBundle(bundle, repo),
          workflow: checked.evidence.workflow,
        },
        signature: checked.evidence,
      };
    }
    if (checked.verdict === 'Mismatch') invalid = checked.evidence;
    if (checked.verdict === 'Error') unchecked = checked.message;
  }
  // One bundle that could not be checked might have been the good one.
  if (unchecked !== undefined || !invalid) {
    return { verdict: 'unknown', message: unchecked ?? 'no bundle was checked' };
  }
  return {
    method: 'Sep55Attestation',
    verdict: 'Mismatch',
    slug: 'sep55_attestation_invalid',
    evidence,
    signature: invalid,
  };
}
