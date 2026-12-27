import { StopWorkerError, TerminalJobError } from './errors';
import type { Job, JobStore } from './types';

/** Exponential backoff: 1, 2, 4 … minutes, capped at an hour. Null once attempts run out. */
export function retryAt(attempts: number, now: number, maxAttempts = 5): number | null {
  if (attempts >= maxAttempts) return null;
  return now + Math.min(60_000 * 2 ** (attempts - 1), 3_600_000);
}

/**
 * Runs due jobs with at most `concurrency` at once, until none are due.
 *
 * A `TerminalJobError` gives up on its job. A `StopWorkerError` puts its job
 * back, lets the other lanes finish theirs, and is then thrown to the caller.
 */
export async function drain(
  store: JobStore,
  run: (job: Job) => Promise<void>,
  { concurrency = 1, now = Date.now }: { concurrency?: number; now?: () => number } = {},
): Promise<void> {
  let stop: StopWorkerError | undefined;
  const lane = async () => {
    while (!stop) {
      const job = await store.claim(now());
      if (!job) return;
      try {
        await run(job);
        await store.complete(job.id);
      } catch (error) {
        let next = retryAt(job.attempts, now());
        if (error instanceof TerminalJobError) next = null;
        if (error instanceof StopWorkerError) {
          stop = error;
          // The job did nothing wrong, so it is never the one to be given up on.
          next ??= now();
        }
        await store.fail(job.id, String(error), next);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, lane));
  if (stop) throw stop;
}
