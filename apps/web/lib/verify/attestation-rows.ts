/**
 * @file apps/web/lib/verify/attestation-rows.ts
 *
 * Presentation model for the verdict page's signature list (#1164): one row per
 * signed attestation from `GET /api/v1/verify/{wasm_hash}` (#1161), so a reader
 * can check each verdict against the verifier who signed it.
 *
 * Rules kept here so they are unit-testable:
 * - Only signed records get a row. Unsigned reports are not signatures.
 * - Rows are ordered by strength of method (an independent SEP-58 rebuild
 *   first), then newest ledger first.
 * - Methods and results are always words, never a colour alone.
 * - A source links to GitHub only when its `sourceUri` is a GitHub repo or a
 *   codeload archive of one. Anything else is shown as text, never as a link.
 * - The signing transaction links to the attestation registry's network, which
 *   can differ from the checked contract's (a testnet registry can attest a
 *   mainnet contract), so `STELLAR_EXPLORER` is never used here.
 *
 * Pure: no env and no network.
 */

import { truncateMiddle } from '../contract-header.ts';
import { resolveNetwork, stellarExpertTxUrl } from '../network.ts';

export type AttestationMethod = 'Sep58Rebuild' | 'Sep55Attestation' | 'OutOfBand' | 'UpgradeCheck';

/** The fields of a #1161 `attestations[]` item that the signature list reads. */
export interface VerifyAttestationItem {
  verifier: { address: string; handle: string | null; name?: string | null };
  signed: boolean;
  method: AttestationMethod | string;
  result: string;
  reason: { code: number; slug: string; text: string } | null;
  sourceUri: string;
  sourceSha256: string | null;
  buildImage: string | null;
  ledger: number | null;
  /** Null once the RPC has dropped the event and no indexer stored it. */
  tx: string | null;
}

/** The parts of the #1161 response the signature list needs. */
export interface VerifySignaturePayload {
  registry: { contractId: string; network: string } | null;
  attestations: readonly VerifyAttestationItem[];
}

export const METHOD_LABELS: Record<AttestationMethod, string> = {
  Sep58Rebuild: 'Rebuilt from source (SEP-58)',
  Sep55Attestation: 'GitHub build attestation (SEP-55)',
  OutOfBand: 'Source submitted separately',
  UpgradeCheck: 'Upgrade check',
};

/** Strongest first: an independent rebuild proves more than the producer's own CI. */
const METHOD_ORDER: Record<AttestationMethod, number> = {
  Sep58Rebuild: 0,
  Sep55Attestation: 1,
  OutOfBand: 2,
  UpgradeCheck: 3,
};

export const RESULT_LABELS: Record<string, string> = {
  Verified: 'Rebuilt code matches',
  Mismatch: 'Rebuilt code does not match',
  Unreproducible: 'Could not be reproduced',
  Error: 'The verifier could not finish the check',
  Passed: 'Passed',
  Failed: 'Failed',
};

/**
 * What a result means for its method. A SEP-55 check verifies GitHub's signature
 * over the build; nothing is rebuilt, so it must never say that something was.
 */
function resultLabel(method: string, result: string): string {
  if (method === 'Sep55Attestation') {
    if (result === 'Verified') return 'GitHub build signature is valid';
    if (result === 'Mismatch') return 'GitHub build signature does not match';
  }
  return RESULT_LABELS[result] ?? `Unknown result (${result})`;
}

export interface GithubSource {
  /** `https://github.com/<owner>/<repo>`. */
  repoUrl: string;
  /** `<owner>/<repo>`. */
  repo: string;
  /** The 40-hex commit, when the URI pins one. */
  commit: string | null;
}

const OWNER = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})';
const REPO = '[A-Za-z0-9._-]{1,100}';
const GITHUB_URI = new RegExp(`^github:(${OWNER})/(${REPO})(?:@([0-9a-f]{40}))?$`);
const CODELOAD_URI = new RegExp(
  `^https://codeload\\.github\\.com/(${OWNER})/(${REPO})/tar\\.gz/([0-9a-f]{40})$`,
);

/**
 * The GitHub repo (and commit) a `source_uri` names, or null when it is not a
 * GitHub repo. `github:<owner>/<repo>` gives the repo only; the same with
 * `@<commit>`, or a codeload tarball URL, gives the repo and its commit.
 */
export function githubSourceFromUri(sourceUri: string): GithubSource | null {
  const match = GITHUB_URI.exec(sourceUri) ?? CODELOAD_URI.exec(sourceUri);
  if (!match || match[2] === '.' || match[2] === '..') return null;
  const repo = `${match[1]}/${match[2]}`;
  return { repoUrl: `https://github.com/${repo}`, repo, commit: match[3] ?? null };
}

export interface TruncatedValue {
  display: string;
  full: string;
}

export type SignatureSource =
  | {
      kind: 'github';
      repo: string;
      repoUrl: string;
      commit: TruncatedValue | null;
      commitUrl: string | null;
    }
  | { kind: 'text'; text: string };

export interface SignatureRow {
  key: string;
  verifier: { handle: string | null; profileHref: string | null; address: string; display: string };
  method: string;
  result: string;
  /** The reason's plain-words text, when the record carries one. */
  reason: string | null;
  source: SignatureSource | null;
  sourceSha256: TruncatedValue | null;
  buildImage: TruncatedValue | null;
  signedAt: string;
  tx: { hash: string; url: string | null } | null;
}

function truncated(value: string | null, head: number, tail: number): TruncatedValue | null {
  return value ? { display: truncateMiddle(value, head, tail), full: value } : null;
}

function sourceOf(sourceUri: string): SignatureSource | null {
  const github = githubSourceFromUri(sourceUri);
  if (github) {
    return {
      kind: 'github',
      repo: github.repo,
      repoUrl: github.repoUrl,
      commit: github.commit ? { display: github.commit.slice(0, 7), full: github.commit } : null,
      commitUrl: github.commit ? `${github.repoUrl}/commit/${github.commit}` : null,
    };
  }
  return sourceUri ? { kind: 'text', text: sourceUri } : null;
}

function methodRank(method: string): number {
  return METHOD_ORDER[method as AttestationMethod] ?? Object.keys(METHOD_ORDER).length;
}

/** One row per signed attestation, strongest method first, then newest ledger first. */
export function buildSignatureRows(payload: VerifySignaturePayload): SignatureRow[] {
  const explorer = payload.registry ? resolveNetwork(payload.registry.network).explorer : null;
  return payload.attestations
    .filter((item) => item.signed)
    .slice()
    .sort(
      (a, b) => methodRank(a.method) - methodRank(b.method) || (b.ledger ?? 0) - (a.ledger ?? 0),
    )
    .map((item) => ({
      key: `${item.verifier.address}:${item.method}:${item.ledger}`,
      verifier: {
        handle: item.verifier.handle,
        profileHref: item.verifier.handle ? `/p/${encodeURIComponent(item.verifier.handle)}` : null,
        address: item.verifier.address,
        display: truncateMiddle(item.verifier.address, 6, 4),
      },
      method: METHOD_LABELS[item.method as AttestationMethod] ?? `Unknown method (${item.method})`,
      result: resultLabel(item.method, item.result),
      reason: item.reason?.text ?? null,
      source: sourceOf(item.sourceUri),
      sourceSha256: truncated(item.sourceSha256, 8, 8),
      buildImage: truncated(item.buildImage, 16, 8),
      signedAt: item.ledger === null ? 'Signed on chain' : `Signed at ledger ${item.ledger}`,
      tx: item.tx
        ? { hash: item.tx, url: explorer ? stellarExpertTxUrl(item.tx, explorer) : null }
        : null,
    }));
}
