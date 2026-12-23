import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import { parseCommand } from './cli-args';
import { loadConfig } from './config';
import { healthServer } from './http';
import { memoryJobStore } from './queue/memory';
import { sendSubmission } from './submit-client';
import { canonicalSubmission, MAX_SUBMISSION_BYTES, submissionsHandler } from './submissions';
import type { Submission } from './tiers/out-of-band';

const TOKEN = 't'.repeat(40);
const SUBMISSION: Submission = {
  wasmHash: 'a'.repeat(64),
  source: { repo: 'github:acme/token', commit: 'c'.repeat(40) },
  build: { image: 'docker.io/stellar/stellar-cli:23.0.0', bldopt: ['--optimize'] },
};

async function serve(token: string | null, perMinute = 100) {
  const store = memoryJobStore();
  const server = healthServer({
    lastTickAt: () => 0,
    checks: {},
    metrics: () => ({}),
    submissions: submissionsHandler({
      token,
      network: 'testnet',
      enqueue: (job, now) => store.enqueue(job, now),
      perMinute,
    }),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (body: string, auth: string | null = `Bearer ${TOKEN}`) =>
    fetch(`${base}/submissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
      body,
    });
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return { base, post, store, close };
}

test('with no token configured, POST /submissions is a 404', async () => {
  const s = await serve(null);
  try {
    assert.equal((await s.post(JSON.stringify(SUBMISSION))).status, 404);
    assert.deepEqual(await s.store.stats(), { queued: 0, running: 0, done: 0, failed: 0 });
  } finally {
    s.close();
  }
});

test('a wrong or missing token is a 401 and queues nothing', async () => {
  const s = await serve(TOKEN);
  try {
    assert.equal(
      (await s.post(JSON.stringify(SUBMISSION), `Bearer ${'x'.repeat(40)}`)).status,
      401,
    );
    assert.equal((await s.post(JSON.stringify(SUBMISSION), `Bearer ${TOKEN}x`)).status, 401);
    assert.equal((await s.post(JSON.stringify(SUBMISSION), null)).status, 401);
    assert.equal((await s.post(JSON.stringify(SUBMISSION), TOKEN)).status, 401);
    assert.equal((await s.store.stats()).queued, 0);
  } finally {
    s.close();
  }
});

test('a 20 KiB body is a 413', async () => {
  const s = await serve(TOKEN);
  try {
    const big = JSON.stringify({ ...SUBMISSION, padding: 'x'.repeat(20 * 1024) });
    assert.ok(big.length > MAX_SUBMISSION_BYTES);
    assert.equal((await s.post(big)).status, 413);
    assert.equal((await s.store.stats()).queued, 0);
  } finally {
    s.close();
  }
});

test('a chunked body with no length is cut off at 16 KiB too', async () => {
  const s = await serve(TOKEN);
  try {
    const chunk = new TextEncoder().encode('x'.repeat(4096));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 6) controller.enqueue(chunk);
        else controller.close();
      },
    });
    const res = await fetch(`${s.base}/submissions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body,
      duplex: 'half',
    } as RequestInit);
    assert.equal(res.status, 413);
  } finally {
    s.close();
  }
});

test('a valid body is a 202 with a job id, and a duplicate gets the same id', async () => {
  const s = await serve(TOKEN);
  try {
    const first = await s.post(JSON.stringify(SUBMISSION));
    assert.equal(first.status, 202);
    const { id } = (await first.json()) as { id: string };
    assert.ok(id);

    // Same submission, other key order and spacing: still one job.
    const reordered = JSON.stringify(
      { build: SUBMISSION.build, source: SUBMISSION.source, wasmHash: SUBMISSION.wasmHash },
      null,
      2,
    );
    const second = await s.post(reordered);
    assert.equal(second.status, 202);
    assert.equal(((await second.json()) as { id: string }).id, id);

    const job = await s.store.get(id);
    assert.equal(job?.kind, 'out_of_band');
    assert.equal(job?.network, 'testnet');
    assert.equal(job?.submission, canonicalSubmission(SUBMISSION));
    assert.equal((await s.store.stats()).queued, 1);
  } finally {
    s.close();
  }
});

test('an invalid submission is a 400 that lists the problems', async () => {
  const s = await serve(TOKEN);
  try {
    const bad = await s.post(
      JSON.stringify({ ...SUBMISSION, build: { image: 'x', bldopt: ['-O'] } }),
    );
    assert.equal(bad.status, 400);
    const body = (await bad.json()) as { problems: string[] };
    assert.ok(body.problems.some((p) => /bldopt/.test(p)));
    assert.equal((await s.post('{not json')).status, 400);
    assert.equal((await s.store.stats()).queued, 0);
  } finally {
    s.close();
  }
});

test('one IP is limited per minute, before the token is checked', async () => {
  const s = await serve(TOKEN, 2);
  try {
    assert.equal((await s.post(JSON.stringify(SUBMISSION), 'Bearer wrong')).status, 401);
    assert.equal((await s.post(JSON.stringify(SUBMISSION))).status, 202);
    const limited = await s.post(JSON.stringify(SUBMISSION));
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '60');
  } finally {
    s.close();
  }
});

test('only POST is accepted on /submissions', async () => {
  const s = await serve(TOKEN);
  try {
    const res = await fetch(`${s.base}/submissions`);
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST');
  } finally {
    s.close();
  }
});

test('submit parses a repo submission and an archive submission', () => {
  const repo = parseCommand([
    'submit',
    '--wasm-hash',
    SUBMISSION.wasmHash,
    '--repo',
    'github:acme/token',
    '--commit',
    'c'.repeat(40),
    '--image',
    'docker.io/stellar/stellar-cli:23.0.0',
    '--bldopt=--optimize',
  ]);
  assert.deepEqual(repo, {
    command: 'submit',
    submission: SUBMISSION,
    server: 'http://127.0.0.1:8080',
  });

  const archive = parseCommand([
    'submit',
    '--wasm-hash',
    SUBMISSION.wasmHash,
    '--archive-uri',
    'https://example.org/src.tar.gz',
    '--sha256',
    'b'.repeat(64),
    '--image',
    'img:1',
    '--bldarg=contract',
    '--bldarg=build',
    '--server',
    'https://verifier.example',
  ]);
  assert.deepEqual(archive, {
    command: 'submit',
    submission: {
      wasmHash: SUBMISSION.wasmHash,
      source: { archiveUri: 'https://example.org/src.tar.gz', sha256: 'b'.repeat(64) },
      build: { image: 'img:1', bldopt: [], bldarg: ['contract', 'build'] },
    },
    server: 'https://verifier.example',
  });
});

test('submit refuses both sources, neither, or a bad field', () => {
  const base = ['submit', '--wasm-hash', SUBMISSION.wasmHash, '--image', 'img:1'];
  for (const extra of [
    [],
    [
      '--repo',
      'github:a/b',
      '--commit',
      'c'.repeat(40),
      '--archive-uri',
      'https://x.org/a',
      '--sha256',
      'b'.repeat(64),
    ],
    ['--repo', 'github:a/b', '--commit', 'abc'],
    ['--repo', 'github:a/b', '--commit', 'c'.repeat(40), '--bldopt=-O'],
  ]) {
    assert.throws(() => parseCommand([...base, ...extra]), JSON.stringify(extra));
  }
});

test('the client posts with the token and returns the job id', async () => {
  const s = await serve(TOKEN);
  try {
    const sent = await sendSubmission({ server: s.base, token: TOKEN, submission: SUBMISSION });
    assert.equal(sent.state, 'queued');
    await assert.rejects(
      sendSubmission({ server: s.base, token: 'w'.repeat(40), submission: SUBMISSION }),
      /refused the submission \(401\)/,
    );
    await assert.rejects(
      sendSubmission({ server: s.base, token: undefined, submission: SUBMISSION }),
      /VERIFIER_SUBMIT_TOKEN/,
    );
  } finally {
    s.close();
  }
});

test('VERIFIER_SUBMIT_TOKEN is optional and must be long, and is never echoed', () => {
  assert.equal(loadConfig({}).submitToken, null);
  assert.equal(loadConfig({ VERIFIER_SUBMIT_TOKEN: TOKEN }).submitToken, TOKEN);
  assert.throws(
    () => loadConfig({ VERIFIER_SUBMIT_TOKEN: 'short-secret' }),
    (err: Error) =>
      /VERIFIER_SUBMIT_TOKEN is too short/.test(err.message) &&
      !err.message.includes('short-secret'),
  );
});
