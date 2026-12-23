export type JobKind = 'auto' | 'out_of_band';
export type JobState = 'queued' | 'running' | 'done' | 'failed';

export interface Job {
  id: string;
  wasmHash: string;
  contractId?: string;
  network: 'testnet' | 'mainnet';
  kind: JobKind;
  submission?: string;
  attempts: number;
  nextRunAt: number;
  state: JobState;
  lastError?: string;
}

export type NewJob = Pick<Job, 'wasmHash' | 'network' | 'kind' | 'contractId' | 'submission'>;

export interface JobStore {
  /** Idempotent: an `auto` job is one per wasm hash. */
  enqueue(job: NewJob, now: number): Promise<Job>;
  claim(now: number): Promise<Job | null>;
  complete(id: string): Promise<void>;
  /** `retryAt` null gives up. */
  fail(id: string, error: string, retryAt: number | null): Promise<void>;
  get(id: string): Promise<Job | null>;
  stats(): Promise<Record<JobState, number>>;
}
