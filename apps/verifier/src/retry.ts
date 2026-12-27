import { logger } from './logger.js';

/**
 * Retry for the registry calls, from the indexer's (`apps/indexer/src/retry.ts`).
 * One difference: an SDK error can quote a whole RPC response, hashes included,
 * so a status code only counts as a separate number.
 */
export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  label?: string;
}

/** The transaction was sent and may still land, so sending another is wrong. */
const STILL_PENDING = /Waited \d+ seconds for transaction to complete/;

const TRANSIENT = [
  /\b429\b/,
  /\b5\d{2}\b/,
  /TRY_AGAIN_LATER/,
  /fetch\s+failed/i,
  /network\s+error/i,
  /econnrefused|econnreset|etimedout|enotfound|eai_again/i,
  /socket\s+hang/i,
  /socket.*timeout/i,
  /aborted/i,
  /timeout.*exceeded/i,
];

/** A 429, a 5xx or a failure to reach the server. */
export function isTransientError(err: unknown): boolean {
  const message = String(err);
  return !STILL_PENDING.test(message) && TRANSIENT.some((pattern) => pattern.test(message));
}

/** Runs `fn` again after a transient error, with full-jitter exponential backoff. */
export async function withRetry<T>(
  fn: () => Promise<T>,
  { maxAttempts = 3, baseDelayMs = 1000, maxDelayMs = 30_000, label = 'retry' }: RetryOptions = {},
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isTransientError(err)) throw err;
      // The message can quote the signed envelope, so only its kind is logged.
      const errorType = err instanceof Error ? err.constructor.name : typeof err;
      if (attempt >= maxAttempts) {
        logger.error({ label, attempt, maxAttempts, errorType }, 'retry.exhausted');
        throw err;
      }
      const delayMs = Math.round(Math.random() * Math.min(baseDelayMs * 2 ** attempt, maxDelayMs));
      logger.warn({ label, attempt, maxAttempts, delayMs, errorType }, 'retry.scheduled');
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}
