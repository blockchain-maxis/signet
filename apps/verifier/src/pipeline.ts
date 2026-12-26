// Runs every enabled tier for one job and signs one attestation per method that actually ran.
// The reader combines them, so one method's result can never replace another's.

import { StopWorkerError } from './queue/errors';

export type Method = 'sep58' | 'sep55' | 'out_of_band';

export interface TierOutcome {
  /** "unknown" means the tier could not run to a conclusion, so nothing is signed. */
  verdict: string;
}

export interface PipelineDeps<W> {
  resolveWasm(wasmHash: string): Promise<W>;
  tiers: Partial<Record<Method, (wasm: W) => Promise<TierOutcome>>>;
  sign(wasmHash: string, method: Method, outcome: TierOutcome): Promise<void>;
}

export async function verifyJob<W>(
  job: { wasmHash: string; kind: 'auto' | 'out_of_band' },
  deps: PipelineDeps<W>,
): Promise<{ signed: Method[]; failed: Method[] }> {
  const wasm = await deps.resolveWasm(job.wasmHash);
  const methods: Method[] = job.kind === 'auto' ? ['sep58', 'sep55'] : ['out_of_band'];
  const signed: Method[] = [];
  const failed: Method[] = [];
  for (const method of methods) {
    const tier = deps.tiers[method];
    if (!tier) continue;
    try {
      const outcome = await tier(wasm);
      if (outcome.verdict === 'unknown') {
        failed.push(method);
        continue;
      }
      await deps.sign(job.wasmHash, method, outcome);
      signed.push(method);
    } catch (error) {
      if (error instanceof StopWorkerError) throw error;
      failed.push(method);
    }
  }
  return { signed, failed };
}
