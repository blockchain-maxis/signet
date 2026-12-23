// Runs scripts/check-production.mjs against a local node:http stub of the
// site. Run with: node --test scripts/check-production.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-production.mjs');

/** A /api/v1/health body, in the v1 success envelope `{ data }` as the route sends it. */
const v1 = (indexer, status = 'ok') => ({
  data: {
    status,
    apiVersion: '1',
    network: 'testnet',
    checks: {},
    ...(indexer ? { indexer } : {}),
  },
});

/** A healthy site. Each value is the JSON or text to serve, or { body, status, delayMs }. */
const HEALTHY = {
  '/': 'Signet: on-chain identity',
  '/handles': 'Directory of handles',
  '/p/alice': 'alice on Signet',
  '/api/health': { status: 'ok' },
  '/api/v1/health': v1({ status: 'up', lastTickAt: '2026-12-23T10:00:00.000Z', lagSeconds: 30 }),
};

/** Serves `routes` on a free port, runs the check against it, and returns its exit code and output. */
async function runAgainst(t, routes, env = {}) {
  const server = createServer((req, res) => {
    const entry = routes[req.url];
    if (entry === undefined) {
      res.writeHead(404).end('not found');
      return;
    }
    const {
      body,
      status = 200,
      delayMs = 0,
    } = entry && typeof entry === 'object' && 'body' in entry ? entry : { body: entry };
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    setTimeout(() => res.writeHead(status, { 'content-type': 'text/plain' }).end(text), delayMs);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const child = spawn(process.execPath, ['--experimental-strip-types', SCRIPT], {
    env: {
      ...process.env,
      PRODUCTION_URL: `http://127.0.0.1:${server.address().port}`,
      PROFILE_HANDLE: 'alice',
      RETRY_DELAY_MS: '0',
      ...env,
    },
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const code = await new Promise((resolve) => child.on('close', resolve));
  return { code, out };
}

test('an all-good site exits 0 and prints the time of every request', async (t) => {
  const { code, out } = await runAgainst(t, HEALTHY);
  assert.equal(code, 0, out);
  for (const p of ['/', '/handles', '/p/alice', '/api/health', '/api/v1/health']) {
    assert.match(out, new RegExp(`✓ ${p.replace(/\//g, '\\/')}: HTTP 200 in \\d+ ms`));
  }
});

test('a degraded v1 health exits 1 naming /api/v1/health', async (t) => {
  const { code, out } = await runAgainst(t, {
    ...HEALTHY,
    '/api/v1/health': v1({ status: 'up', lastTickAt: null, lagSeconds: 0 }, 'degraded'),
  });
  assert.equal(code, 1, out);
  assert.match(out, /✗ \/api\/v1\/health: status "degraded"/);
});

test('an indexer that is down exits 1', async (t) => {
  const { code, out } = await runAgainst(t, {
    ...HEALTHY,
    '/api/v1/health': v1({ status: 'down', lastTickAt: null, lagSeconds: null }),
  });
  assert.equal(code, 1, out);
  assert.match(out, /✗ \/api\/v1\/health: indexer is down/);
});

test('a lag of 901 s exits 1; 900 s is still within the limit', async (t) => {
  const lagged = (lagSeconds) => ({
    ...HEALTHY,
    '/api/v1/health': v1({ status: 'up', lastTickAt: 'x', lagSeconds }),
  });
  const over = await runAgainst(t, lagged(901));
  assert.equal(over.code, 1, over.out);
  assert.match(
    over.out,
    /✗ \/api\/v1\/health: indexer lag 901 s, over MAX_INDEXER_LAG_SECONDS 900/,
  );

  const at = await runAgainst(t, lagged(900));
  assert.equal(at.code, 0, at.out);

  const custom = await runAgainst(t, lagged(120), { MAX_INDEXER_LAG_SECONDS: '60' });
  assert.equal(custom.code, 1, custom.out);
  assert.match(custom.out, /indexer lag 120 s, over MAX_INDEXER_LAG_SECONDS 60/);
});

test(
  'a 10.5 s response exits 1 naming the path and the duration',
  { timeout: 60_000 },
  async (t) => {
    const { code, out } = await runAgainst(t, {
      ...HEALTHY,
      '/handles': { body: 'Directory of handles', delayMs: 10_500 },
    });
    assert.equal(code, 1, out);
    assert.match(out, /✗ \/handles: took 1\d{4} ms, over MAX_RESPONSE_MS 10000/);
    assert.match(out, /✓ \/api\/v1\/health: HTTP 200 in \d+ ms/, 'the other checks still run');
  },
);

test('indexer "skipped" passes unless REQUIRE_INDEXER=true', async (t) => {
  const skipped = {
    ...HEALTHY,
    '/api/v1/health': v1({ status: 'skipped', lastTickAt: null, lagSeconds: null }),
  };
  const relaxed = await runAgainst(t, skipped);
  assert.equal(relaxed.code, 0, relaxed.out);

  const strict = await runAgainst(t, skipped, { REQUIRE_INDEXER: 'true' });
  assert.equal(strict.code, 1, strict.out);
  assert.match(strict.out, /✗ \/api\/v1\/health: indexer is "skipped" and REQUIRE_INDEXER=true/);

  const missing = await runAgainst(
    t,
    { ...HEALTHY, '/api/v1/health': v1(null) },
    { REQUIRE_INDEXER: 'true' },
  );
  assert.equal(missing.code, 1, missing.out);
  assert.match(missing.out, /indexer is "missing"/);
});

test('a failure is retried once, so a blip that recovers passes', async (t) => {
  let calls = 0;
  const flaky = {
    ...HEALTHY,
    get '/api/health'() {
      calls += 1;
      return calls === 1 ? { body: 'starting', status: 503 } : { status: 'ok' };
    },
  };
  const { code, out } = await runAgainst(t, flaky);
  assert.equal(code, 0, out);
  assert.match(out, /… \/api\/health failed first attempt \(HTTP 503/);
  assert.equal(calls, 2);
});

test('a v1 health without the data envelope fails rather than passing unread', async (t) => {
  const { code, out } = await runAgainst(t, { ...HEALTHY, '/api/v1/health': { status: 'ok' } });
  assert.equal(code, 1, out);
  assert.match(out, /✗ \/api\/v1\/health: HTTP 200, body: \{"status":"ok"\}/);
});

test('an invalid limit is refused before any request', async (t) => {
  const { code, out } = await runAgainst(t, HEALTHY, { MAX_RESPONSE_MS: 'fast' });
  assert.equal(code, 2, out);
  assert.match(out, /Invalid MAX_RESPONSE_MS: "fast"/);
});
