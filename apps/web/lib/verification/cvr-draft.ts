/**
 * Signet's signed attestations in the shape of the draft Contract Verification
 * Registry API (stellar-protocol#1944, #1186).
 *
 * The draft has no way to mark a result as unsigned, so only signed records are
 * served, and a hash nobody signed for is a 404. It defines bodies for 2xx and
 * 400 only: every other status answers without one.
 */

import { explorerFor } from '../contract-header.ts';
import { stellarExpertTxUrl } from '../network.ts';
import { appUrl } from '../public-env.ts';
import { LIMITS, rateLimitDecision, type RateLimitRefusal } from '../rate-limit-policy.ts';
import {
  getVerification,
  type VerificationAttestationItem,
  type VerificationResponse,
  type VerifyResult,
} from './verify.ts';

const WASM_HASH_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
/** The draft's rule for `bldimg`: a registry host, a path and a pinned digest. */
const BUILD_IMAGE_RE = /^(?:localhost(?::\d+)?|[^\s@/]*[.:][^\s@/]*)\/[^\s@]+@sha256:[0-9a-f]{64}$/;

export interface DraftVerification {
  verifier: { name: string; url?: string };
  status: 'verified' | 'mismatched' | 'unverified';
  out_of_band?: true;
  bldimg?: string;
  source_repo?: string;
  source_rev?: string;
  rebuilt_hash?: string;
  processed_at?: string;
  results_urls: string[];
}

export interface DraftDocument {
  schema_version: '1.0';
  wasm_hash: string;
  updated_at: string;
  source_code_verifications: DraftVerification[];
}

function toDraftItem(
  item: VerificationAttestationItem,
  { wasmHash, registry }: VerificationResponse,
  base: string,
): DraftVerification {
  const { handle, name, address } = item.verifier;
  // The draft requires `rebuilt_hash` on a mismatch, so a record without one
  // cannot be served as a mismatch.
  const status = item.status === 'mismatched' && !item.rebuiltHash ? 'unverified' : item.status;
  const rev = item.sourceRev?.toLowerCase();

  const results = [`${base}/verify/${wasmHash}`];
  if (item.tx && registry) {
    results.unshift(stellarExpertTxUrl(item.tx, explorerFor(registry.network)));
  }

  return {
    verifier: handle
      ? { name: `@${handle}`, url: `${base}/p/${encodeURIComponent(handle)}` }
      : { name: name || address },
    status,
    // Without this flag the draft reads a result as a SEP-58 rebuild.
    ...(item.method !== 'Sep58Rebuild' && { out_of_band: true as const }),
    ...(item.buildImage && BUILD_IMAGE_RE.test(item.buildImage) && { bldimg: item.buildImage }),
    ...(item.sourceRepo && { source_repo: item.sourceRepo }),
    ...(rev && COMMIT_RE.test(rev) && { source_rev: rev }),
    ...(status === 'mismatched' && { rebuilt_hash: item.rebuiltHash! }),
    // The draft forbids `processed_at` on an unverified result.
    ...(status !== 'unverified' && item.processedAt && { processed_at: item.processedAt }),
    results_urls: results,
  };
}

/** The draft's document, or `null` when no signed record exists for the hash. */
export function toDraftDocument(
  verification: VerificationResponse,
  base: string = appUrl(),
): DraftDocument | null {
  const signed = verification.attestations.filter((item) => item.signed);
  if (signed.length === 0) return null;
  return {
    schema_version: '1.0',
    wasm_hash: verification.wasmHash,
    updated_at: signed
      .map((item) => item.processedAt)
      .sort()
      .at(-1)!,
    source_code_verifications: signed.map((item) => toDraftItem(item, verification, base)),
  };
}

/** `{hash}.json` → `{hash}`; anything else → null. */
export function hashFromFile(file: string): string | null {
  return file.endsWith('.json') ? file.slice(0, -'.json'.length) : null;
}

export interface CvrDraftDeps {
  verify?: (wasmHash: string) => Promise<VerifyResult>;
  limit?: (headers: Headers) => Promise<RateLimitRefusal | null>;
  base?: string;
}

const HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Cache-Control': 'no-store',
};

type Ctx = { params: Promise<{ file: string }> };

export function cvrDraftHandler(deps: CvrDraftDeps = {}) {
  const verify = deps.verify ?? ((hash) => getVerification(hash));
  const limit =
    deps.limit ?? ((headers) => rateLimitDecision(headers, 'v1Verify', LIMITS.v1Verify));

  return async (req: Request, ctx: Ctx): Promise<Response> => {
    const empty = (status: number, headers: Record<string, string> = {}) =>
      new Response(null, { status, headers: { ...HEADERS, ...headers } });
    const json = (status: number, body: unknown) =>
      new Response(req.method === 'HEAD' ? null : JSON.stringify(body), {
        status,
        headers: { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
      });

    if (req.method === 'OPTIONS') return empty(204, { 'Access-Control-Max-Age': '86400' });

    const refusal = await limit(req.headers);
    if (refusal) return empty(429, { 'Retry-After': String(refusal.retryAfter) });

    const hash = hashFromFile((await ctx.params).file);
    if (hash === null) return empty(404);
    if (!WASM_HASH_RE.test(hash)) {
      return json(400, {
        schema_version: '1.0',
        error: '400_invalid_wasm_hash',
        message: 'wasm_hash must be 64 lowercase hexadecimal characters.',
      });
    }

    const result = await verify(hash).catch(() => null);
    if (!result?.ok) return empty(503);
    const document = toDraftDocument(result.data, deps.base);
    return document ? json(200, document) : empty(404);
  };
}
