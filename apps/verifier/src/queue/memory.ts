import type { Job, JobState, JobStore, NewJob } from './types';

const keyOf = (job: NewJob) =>
  job.kind === 'auto' ? job.wasmHash : `${job.wasmHash}:${job.submission ?? ''}`;

export function memoryJobStore(): JobStore {
  const jobs = new Map<string, Job>();
  const update = (id: string, patch: Partial<Job>) => {
    const job = jobs.get(id);
    if (!job) throw new Error(`Unknown job ${id}`);
    jobs.set(id, { ...job, ...patch });
  };
  return {
    async enqueue(input, now) {
      const id = keyOf(input);
      const existing = jobs.get(id);
      if (existing) return { ...existing };
      const job: Job = { ...input, id, attempts: 0, nextRunAt: now, state: 'queued' };
      jobs.set(id, job);
      return { ...job };
    },
    async claim(now) {
      const next = [...jobs.values()]
        .filter((job) => job.state === 'queued' && job.nextRunAt <= now)
        .sort((a, b) => a.nextRunAt - b.nextRunAt)[0];
      if (!next) return null;
      update(next.id, { state: 'running', attempts: next.attempts + 1 });
      return { ...jobs.get(next.id)! };
    },
    async complete(id) {
      update(id, { state: 'done', lastError: undefined });
    },
    async fail(id, error, retryAt) {
      update(
        id,
        retryAt === null
          ? { state: 'failed', lastError: error }
          : { state: 'queued', nextRunAt: retryAt, lastError: error },
      );
    },
    async get(id) {
      const job = jobs.get(id);
      return job ? { ...job } : null;
    },
    async stats() {
      const counts: Record<JobState, number> = { queued: 0, running: 0, done: 0, failed: 0 };
      for (const job of jobs.values()) counts[job.state]++;
      return counts;
    },
  };
}
