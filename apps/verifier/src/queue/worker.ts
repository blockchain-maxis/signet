import type { Job, JobStore } from './types';

/** Exponential backoff: 1, 2, 4 … minutes, capped at an hour. Null once attempts run out. */
export function retryAt(attempts: number, now: number, maxAttempts = 5): number | null {
  if (attempts >= maxAttempts) return null;
  return now + Math.min(60_000 * 2 ** (attempts - 1), 3_600_000);
}

/** Runs due jobs with at most `concurrency` at once, until none are due. */
export async function drain(
  store: JobStore,
  run: (job: Job) => Promise<void>,
  { concurrency = 1, now = Date.now }: { concurrency?: number; now?: () => number } = {},
): Promise<void> {
  const lane = async () => {
    for (let job = await store.claim(now()); job; job = await store.claim(now())) {
      try {
        await run(job);
        await store.complete(job.id);
      } catch (error) {
        await store.fail(job.id, String(error), retryAt(job.attempts, now()));
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, lane));
}
