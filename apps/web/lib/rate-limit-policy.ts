import { logger } from './logger.ts';
import { rateLimit } from './rate-limit.ts';
import { clientIp } from './security.ts';

/**
 * The rate-limiting policy for the REST route handlers under `app/api` — the
 * budgets themselves, and the decision of whether a given request is over one.
 *
 * Kept separate from `rate-limit-http.ts` so it can be unit tested: that module
 * imports `next/server` for `NextResponse`, and the `next` package ships no
 * `exports` map, so Node's ESM resolver cannot load the `next/server` subpath
 * under `node --test`. Everything here is plain TypeScript over `Headers`, so
 * the table and the enforcement are both reachable from a test. Same split, and
 * the same reason, as `lib/sitemap.ts`.
 *
 * The tRPC procedures have gone through `rateLimit()` from the start, but the
 * hand-written route handlers never did — so the endpoints that cost the most
 * to serve were the only ones anyone could call without limit:
 *
 *   • `GET /api/auth/sep10` builds and *signs* a challenge transaction. It is
 *     unauthenticated and serves `Access-Control-Allow-Origin: *`, so any web
 *     page in the world could drive ed25519 signing on this server.
 *
 * Buckets are namespaced per endpoint so a flood against one cannot exhaust
 * another's budget, and so the auth endpoints can be held to a much tighter
 * limit than ordinary reads.
 */

/**
 * A positive integer from the environment, else `fallback`. Lets a deployment
 * (or the e2e server, whose whole suite shares one `unknown` IP bucket) move a
 * budget without a code change.
 */
function positiveIntFromEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Per-minute allowances, chosen against what each endpoint costs to serve. */
export const LIMITS = {
  /** Signs a transaction per call — the most expensive unauthenticated path. */
  sep10: 12,
  /**
   * Mints a pairing code for an unauthenticated CLI. Same shape as `sep10` —
   * anyone on the internet can drive it — so it gets the same tight budget.
   */
  cliPairStart: 12,
  /** Verifies an ed25519 signature per call, like `sep10`. */
  cliPairComplete: 12,
  /**
   * Read-only progress check, and the one endpoint a CLI is *meant* to call
   * repeatedly — a bounded wait polling every couple of seconds for the
   * pairing's five-minute TTL is normal traffic, not abuse. Budgeted well
   * above the others for that reason; it mints nothing, signs nothing, and
   * needs a poll token that never appears in the pairing URL.
   */
  cliPairStatus: 120,
  /** Builds/verifies a CLI-link challenge — same signing cost as `sep10`. */
  cliLink: 12,
  /** Sign-out-everywhere: authenticated and rare, so a tight bucket is plenty. */
  authRevoke: 10,
  /** Plain reads; generous, still bounded. */
  read: 60,
  /** Public v1 REST API read-only endpoints (anonymous per-IP budget). */
  v1Read: 60,
  /** Attestations for one wasm hash, which may cost contract reads. */
  /** Verify and provenance: a simulation, an event query and third-party fetches per call. */
  v1Verify: 30,
  /** Evidence: one call can do that for up to 20 contracts. */
  v1Evidence: 6,
  /**
   * Public v1 REST API read-only endpoints (keyed tier, higher budget).
   * Configurable via API_KEY_RATE_LIMIT_PER_MIN env var (default: 300).
   */
  get v1Keyed(): number {
    const envVal = process.env.API_KEY_RATE_LIMIT_PER_MIN;
    if (envVal) {
      const parsed = parseInt(envVal, 10);
      if (!isNaN(parsed) && parsed > 0) return parsed;
    }
    return 300;
  },
  /**
   * Generates a downloadable TypeScript client stub (ZIP). CPU-intensive AST
   * generation and zip compression, unauthenticated per IP. Budgeted tightly
   * like auth verification to prevent resource exhaustion.
   */
  stubTs: 15,
  /**
   * Generates the downloadable Go client stub (one .go file). Cheaper than the
   * TypeScript ZIP but the same anonymous per-IP exposure, so the same budget.
   */
  stubGo: 15,
  /**
   * Reads a page of contract operations. A plain database read, generous but bounded per IP.
   */
  contractOperations: 60,
  /**
   * Renders the contract documentation page. Each uncached render can trigger
   * RPC and Horizon calls (which walk operations), so it is budgeted tighter than a plain read.
   */
  contractPage: positiveIntFromEnv('SIGNET_CONTRACT_PAGE_RATE_LIMIT_PER_MIN', 30),
  /**
   * Renders the verdict page. Each render can cost an instance read and the
   * attestation registry's contract reads, like `v1Verify`.
   */
  verifyPage: positiveIntFromEnv('SIGNET_VERIFY_PAGE_RATE_LIMIT_PER_MIN', 30),
  /**
   * Browser-posted CSP violation reports. A genuinely broken directive can fire
   * once per blocked subresource, so the ceiling is high enough that a real
   * page's first load reports in full, and still bounded — the endpoint is
   * unauthenticated and its payload is attacker-influenceable.
   */
  cspReport: 120,
} as const;

export type RateLimitBucket = keyof typeof LIMITS;

export const WINDOW_MS = 60_000;

/** What a caller must be told when it is over budget. */
export interface RateLimitRefusal {
  /** Seconds until the bucket refills; at least 1, for the `retry-after` header. */
  retryAfter: number;
}

/**
 * Decide whether `headers` are over budget in `bucket`, and log the refusal.
 *
 * Returns `null` to continue, or the refusal to render. `enforceRateLimit` in
 * `rate-limit-http.ts` is the thin wrapper that turns this into a `429`.
 */
export async function rateLimitDecision(
  headers: Headers,
  bucket: string,
  max: number,
  windowMs: number = WINDOW_MS,
): Promise<RateLimitRefusal | null> {
  const ip = clientIp(headers);
  const { ok, resetMs } = await rateLimit(`http:${bucket}:${ip}`, max, windowMs);
  if (ok) return null;

  const retryAfter = Math.max(1, Math.ceil(resetMs / 1000));
  logger.warn({ bucket, ip, retryAfter }, 'http.rateLimited');
  return { retryAfter };
}
