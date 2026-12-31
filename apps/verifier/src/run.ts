/**
 * What each `signet-verifier` command does (#1147, #1152).
 *
 * `verify` checks one contract, `seed` works through a file of them, and `run`
 * keeps working the job queue until it is told to stop.
 */

import { requireEligibility } from './chain/register.js';
import type { VerifierConfig } from './config.js';
import { startIndexerFeed, runIndexerFeed } from './feeds/indexer.js';
import { logger } from './logger.js';
import type { Job, JobStore } from './queue/types.js';
import { drain } from './queue/worker.js';
import { loadSeeds } from './seeds.js';
import { verifyTarget, type VerifyReport } from './verify-wasm.js';

const IDLE_MS = 5_000;

type Verify = (target: string, config: VerifierConfig) => Promise<VerifyReport>;

export function printReport(report: VerifyReport, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`${report.target}\n  wasm ${report.wasmHash} (${report.network})`);
  for (const r of report.results) {
    const from = r.sourceUri ? ` from ${r.sourceUri}${r.commit ? `@${r.commit}` : ''}` : '';
    const tx = r.attestation.status === 'submitted' ? `, tx ${r.attestation.txHash}` : '';
    const why = r.slug ? ` (${r.slug})` : '';
    console.log(`  ${r.method}: ${r.verdict}${why}${from} [${r.attestation.status}${tx}]`);
  }
  for (const m of report.failed) console.log(`  ${m}: no conclusion, nothing signed`);
  for (const m of report.notChecked) console.log(`  ${m}: not checked by this verifier`);
}

/** One queued job. A tier without a conclusion fails the job, so it is retried. */
export async function runJob(
  job: Job,
  config: VerifierConfig,
  verify: Verify = verifyTarget,
): Promise<void> {
  if (job.kind !== 'auto') throw new Error('out-of-band jobs are not supported by this verifier');
  const report = await verify(job.wasmHash, config);
  if (report.failed.length > 0) throw new Error(`no conclusion from: ${report.failed.join(', ')}`);
}

/** Verifies every entry of a seed file. One failure does not end the run. */
export async function runSeeds(
  file: string,
  config: VerifierConfig,
  verify: Verify = verifyTarget,
): Promise<{ done: number; failed: number }> {
  const seeds = await loadSeeds(file);
  if (seeds.network !== config.sourceNetwork) {
    throw new Error(
      `${file} lists ${seeds.network} contracts, but VERIFIER_SOURCE_NETWORK is ${config.sourceNetwork}`,
    );
  }
  await requireEligibility(config);
  let done = 0;
  let failed = 0;
  for (const entry of seeds.entries) {
    const target = entry.contractId ?? entry.wasmHash!;
    try {
      const report = await verify(target, config);
      printReport(report, false);
      if (report.failed.length > 0) failed++;
      else done++;
    } catch (err) {
      failed++;
      logger.error({ target, label: entry.label, error: String(err) }, 'seed.failed');
    }
  }
  return { done, failed };
}

/** Works the queue until `signal` aborts. The job in hand is always finished. */
export async function runLoop(
  config: VerifierConfig,
  signal: AbortSignal,
  deps: { store?: JobStore; verify?: Verify; idleMs?: number } = {},
): Promise<void> {
  await requireEligibility(config);
  // Loaded here because only the queue needs the Prisma client.
  const managed = deps.store
    ? { store: deps.store, prisma: null, close: async () => {} }
    : (await import('./queue/postgres.js')).createJobStore(config.databaseUrl);
  let feed: { stop: () => void } | undefined;
  if (managed.prisma && config.indexerFeedIntervalMs !== null) {
    const source = { db: managed.prisma, store: managed.store };
    const onError = (err: unknown) => logger.error({ error: String(err) }, 'feed.failed');
    await runIndexerFeed(source).catch(onError);
    feed = startIndexerFeed(source, config.indexerFeedIntervalMs, onError);
  }
  // Stopping means claiming nothing more, so an aborted loop looks empty.
  const store: JobStore = Object.create(managed.store, {
    claim: { value: async (now: number) => (signal.aborted ? null : managed.store.claim(now)) },
  });
  try {
    while (!signal.aborted) {
      await drain(store, (job) => runJob(job, config, deps.verify), {
        concurrency: config.concurrency,
      });
      if (signal.aborted) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, deps.idleMs ?? IDLE_MS);
        function done() {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          resolve();
        }
        signal.addEventListener('abort', done);
      });
    }
  } finally {
    feed?.stop();
    await managed.close();
  }
}
