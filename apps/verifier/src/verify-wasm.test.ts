import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { VerifierConfig } from './config';
import type { TierOutcome } from './outcome';
import { StopWorkerError, TerminalJobError } from './queue/errors';
import { memoryJobStore } from './queue/memory';
import { runJob, runLoop } from './run';
import type { Sep55TierOutcome } from './tiers/sep55-tier';
import { verifyTarget, type VerifyReport } from './verify-wasm';

const HASH = 'ab'.repeat(32);
const config = { dryRun: true, concurrency: 1, handle: '', publicKey: null } as VerifierConfig;

/** A wasm module whose only section is `contractmetav0` with these entries. */
function wasmWith(meta: Record<string, string>): Uint8Array {
  const str = (s: string) => {
    const b = Buffer.from(s);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    return Buffer.concat([len, b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
  };
  const leb = (n: number) => {
    const out: number[] = [];
    do {
      out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0));
      n >>>= 7;
    } while (n > 0);
    return Buffer.from(out);
  };
  const entries = Object.entries(meta).map(([k, v]) =>
    Buffer.concat([Buffer.alloc(4), str(k), str(v)]),
  );
  const name = Buffer.from('contractmetav0');
  const body = Buffer.concat([leb(name.length), name, ...entries]);
  const header = Buffer.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
  return entries.length === 0
    ? header
    : Buffer.concat([header, Buffer.from([0]), leb(body.length), body]);
}

const verified: Sep55TierOutcome = {
  method: 'Sep55Attestation',
  verdict: 'Verified',
  evidence: { sourceUri: 'github:owner/repo', commit: 'c'.repeat(40) },
};

async function run(meta: Record<string, string>, sep55: Sep55TierOutcome = verified) {
  const signed: TierOutcome[] = [];
  const repos: (string | undefined)[] = [];
  const report = await verifyTarget(HASH, config, {
    resolve: async () => ({
      ok: true,
      wasmHash: HASH,
      bytes: wasmWith(meta),
      network: 'mainnet',
    }),
    sep55: async (_hash, repo) => {
      repos.push(repo);
      return repo ? sep55 : null;
    },
    submit: async (_hash, outcome) => {
      signed.push(outcome);
      return { status: 'dry_run' };
    },
  });
  return { report, signed, repos };
}

test('a wasm that names its repository gets one SEP-55 attestation', async () => {
  const { report, signed, repos } = await run({ source_repo: 'github:owner/repo' });
  assert.deepEqual(repos, ['github:owner/repo']);
  assert.deepEqual(
    signed.map((o) => [o.method, o.verdict]),
    [['Sep55Attestation', 'Verified']],
  );
  assert.equal(report.results[0]!.commit, 'c'.repeat(40));
});

test('a wasm with no build metadata is signed as such, once', async () => {
  const { signed } = await run({ rsver: '1.90.0' });
  assert.deepEqual(
    signed.map((o) => [o.method, o.verdict, o.slug]),
    [['Sep58Rebuild', 'Unreproducible', 'sep58_metadata_missing']],
  );
});

test('SEP-58 metadata that was not rebuilt is reported, never signed', async () => {
  const { report, signed } = await run({ source_sha256: 'd'.repeat(64) });
  assert.deepEqual(signed, []);
  assert.deepEqual(report.notChecked, ['sep58']);
});

test('no conclusion signs nothing and is reported as failed', async () => {
  const { report, signed } = await run(
    { source_repo: 'github:owner/repo' },
    { verdict: 'unknown', message: 'GitHub answered 429' },
  );
  assert.deepEqual(signed, []);
  assert.deepEqual(report.failed, ['sep55']);
});

test('a Stellar asset contract has nothing to verify and is not retried', async () => {
  const resolve = async () =>
    ({
      ok: false,
      kind: 'stellar_asset',
      contractId: 'C',
      network: 'mainnet',
      transient: false,
    }) as const;
  await assert.rejects(verifyTarget('C', config, { resolve }), TerminalJobError);
});

const report = (failed: VerifyReport['failed']): VerifyReport => ({
  target: HASH,
  wasmHash: HASH,
  network: 'mainnet',
  results: [],
  failed,
  notChecked: [],
});

test('a job with a tier that did not conclude is retried', async () => {
  const store = memoryJobStore();
  const job = await store.enqueue({ wasmHash: HASH, network: 'mainnet', kind: 'auto' }, 0);
  await assert.rejects(runJob(job, config, async () => report(['sep55'])));
  await runJob(job, config, async () => report([]));
});

test('the loop finishes the job in hand, claims no other and returns', async () => {
  const store = memoryJobStore();
  const stop = new AbortController();
  for (const wasmHash of ['a1'.repeat(32), 'b2'.repeat(32)]) {
    await store.enqueue({ wasmHash, network: 'mainnet', kind: 'auto' }, 0);
  }
  await runLoop(config, stop.signal, {
    store,
    verify: async () => {
      stop.abort();
      return report([]);
    },
  });
  assert.deepEqual(await store.stats(), { queued: 1, running: 0, done: 1, failed: 0 });
});

test('a verifier that may not sign stops the loop', async () => {
  const store = memoryJobStore();
  await store.enqueue({ wasmHash: HASH, network: 'mainnet', kind: 'auto' }, 0);
  const verify = async () => Promise.reject(new StopWorkerError('suspended'));
  await assert.rejects(
    runLoop(config, new AbortController().signal, { store, verify }),
    StopWorkerError,
  );
});
