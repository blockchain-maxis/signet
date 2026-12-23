#!/usr/bin/env node
// Production-site guard: requests the DEPLOYED site and asserts the pages a
// visitor actually hits still serve. CI's e2e suite exercises a local build;
// nothing in it touches the environment variables, middleware CSP, real RPC,
// or CDN that only exist once deployed — so production can 500 while the
// repository stays green. This script is the check that notices.
//
// Five requests, chosen to cover the distinct serving paths:
//   /              the marketing home (static)
//   /handles       the directory (server-rendered, reads the registry)
//   /p/{handle}    a profile page (the product). {handle} is PROFILE_HANDLE
//                  when set, else the first handle the site itself lists via
//                  tRPC `profile.list` (real DB/chain bindings only). With no
//                  handle bound anywhere, an unbound handle is requested
//                  instead and must render the not-found page (404), which
//                  still proves the route resolves without a 5xx.
//   /api/health    the liveness/readiness probe ("/health" as a bare path is
//                  not a route — the probe lives under /api)
//   /api/v1/health the public health report, which also says whether the
//                  indexer is keeping up (`indexer.status`, `lagSeconds`)
//
// Every request is timed and its duration printed. One slower than
// MAX_RESPONSE_MS fails: a page that takes 20-30 s to load is broken for a
// visitor even when it answers 200.
//
// Exits non-zero naming each offender. A `degraded` health status fails too:
// the endpoint itself stays HTTP 200 on a DB outage so load balancers don't
// kill the pods, but the whole point of THIS job is to tell a human.
//
// The script has no dependencies. Run with `node --experimental-strip-types`.
//
// Env:
//   PRODUCTION_URL           Site to check (default: the production deployment).
//   PROFILE_HANDLE           Profile to spot-check (default: the first listed handle).
//   MAX_INDEXER_LAG_SECONDS  Fail when the indexer's last tick is older (default 900).
//   MAX_RESPONSE_MS          Fail any request slower than this (default 10000).
//   REQUIRE_INDEXER          `true`: also fail when the site has no database, so
//                            /api/v1/health reports the indexer as `skipped`.
//   RETRY_DELAY_MS           Pause before the one retry (default 30000).
//                            scripts/check-production.test.mjs sets it to 0.

const BASE = (process.env.PRODUCTION_URL ?? 'https://signet-web-pearl.vercel.app').replace(
  /\/+$/,
  '',
);

function intEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    console.error(`Invalid ${name}: "${raw}". Expected a non-negative integer.`);
    process.exit(2);
  }
  return n;
}

const MAX_INDEXER_LAG_SECONDS = intEnv('MAX_INDEXER_LAG_SECONDS', 900);
const MAX_RESPONSE_MS = intEnv('MAX_RESPONSE_MS', 10_000);
const RETRY_DELAY_MS = intEnv('RETRY_DELAY_MS', 30_000);
const REQUIRE_INDEXER = process.env.REQUIRE_INDEXER === 'true';

/** A syntactically valid handle nobody should ever bind, for the 404 path. */
const UNBOUND_HANDLE = 'signet-production-check-unbound';

/** One GET, timed from the request to the last byte of the body. */
async function request(path) {
  const start = performance.now();
  const ms = () => Math.round(performance.now() - start);
  try {
    const res = await fetch(`${BASE}${path}`, {
      redirect: 'follow',
      headers: { 'user-agent': 'signet-production-check' },
      signal: AbortSignal.timeout(20_000),
    });
    const body = await res.text();
    return { status: res.status, body, ms: ms() };
  } catch (err) {
    return { error: err.message ?? String(err), ms: ms() };
  }
}

/** Parses a JSON body, or returns null. */
function json(body) {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/**
 * The handle to spot-check: PROFILE_HANDLE, else the first handle the site
 * lists. Null when nothing is bound anywhere (or the list is unreadable —
 * which the profile check below then surfaces as its own failure mode).
 */
async function pickHandle() {
  if (process.env.PROFILE_HANDLE) return process.env.PROFILE_HANDLE;
  const r = await request('/api/trpc/profile.list');
  if (r.error || r.status !== 200) return null;
  try {
    const list = JSON.parse(r.body)?.result?.data;
    return Array.isArray(list) && typeof list[0] === 'string' ? list[0] : null;
  } catch {
    return null;
  }
}

const HANDLE = await pickHandle();

// Each check returns null when the response is right, else what is wrong.
const page = (marker) => (r) =>
  r.status === 200 && r.body.includes(marker)
    ? null
    : `HTTP ${r.status}, response did not look like the page`;

const profileCheck = HANDLE
  ? { path: `/p/${HANDLE}`, check: page(HANDLE) }
  : {
      path: `/p/${UNBOUND_HANDLE}`,
      check: (r) => (r.status === 404 ? null : `HTTP ${r.status}, expected 404`),
    };

const checks = [
  { path: '/', check: page('Signet') },
  { path: '/handles', check: page('Directory') },
  profileCheck,
  {
    path: '/api/health',
    check: (r) => {
      const health = json(r.body);
      if (r.status !== 200 || !health) return `HTTP ${r.status}, body: ${r.body.slice(0, 200)}`;
      // `degraded` means the DB check failed in production — serve-able, but
      // exactly the kind of environment-only breakage this job exists to report.
      return health.status === 'ok'
        ? null
        : `status "${health.status}", body: ${r.body.slice(0, 200)}`;
    },
  },
  {
    path: '/api/v1/health',
    check: (r) => {
      // v1 wraps every success in `{ "data": … }` (apps/web/lib/api/v1/http.ts).
      const health = json(r.body)?.data;
      if (r.status !== 200 || !health) return `HTTP ${r.status}, body: ${r.body.slice(0, 200)}`;
      const problems = [];
      if (health.status !== 'ok') problems.push(`status "${health.status}"`);
      const indexer = health.indexer;
      if (indexer?.status === 'down') problems.push('indexer is down');
      if (typeof indexer?.lagSeconds === 'number' && indexer.lagSeconds > MAX_INDEXER_LAG_SECONDS) {
        problems.push(
          `indexer lag ${indexer.lagSeconds} s, over MAX_INDEXER_LAG_SECONDS ${MAX_INDEXER_LAG_SECONDS}`,
        );
      }
      // `skipped`: the site has no database, so there is no indexer to report on.
      if (REQUIRE_INDEXER && (!indexer || indexer.status === 'skipped')) {
        problems.push(`indexer is "${indexer?.status ?? 'missing'}" and REQUIRE_INDEXER=true`);
      }
      return problems.length ? problems.join('; ') : null;
    },
  },
];

/** What is wrong with a response, counting a slow one; null when nothing is. */
function verdict(check, r) {
  if (r.error) return `unreachable after ${r.ms} ms: ${r.error}`;
  const wrong = check(r);
  if (wrong) return wrong;
  if (r.ms > MAX_RESPONSE_MS) return `took ${r.ms} ms, over MAX_RESPONSE_MS ${MAX_RESPONSE_MS}`;
  return null;
}

console.log(`Checking production site ${BASE}\n`);

// One retry after a pause, for ANY failed check — a network error, a 5xx, or
// a response that didn't look like the page (a health probe reporting
// `degraded` while a scaled-to-zero database wakes up is exactly this shape).
// A cold start or transient blip should not page anyone; two failures a
// minute apart is a real signal.
let failures = 0;
for (const { path, check } of checks) {
  let r = await request(path);
  let wrong = verdict(check, r);
  if (wrong) {
    console.log(
      `  … ${path} failed first attempt (${wrong}), retrying in ${RETRY_DELAY_MS / 1000}s`,
    );
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    r = await request(path);
    wrong = verdict(check, r);
  }
  if (wrong) {
    console.error(`✗ ${path}: ${wrong}`);
    failures += 1;
  } else {
    console.log(`✓ ${path}: HTTP ${r.status} in ${r.ms} ms`);
  }
}

if (failures > 0) {
  console.error(`\n${failures} production check(s) failed against ${BASE}.`);
  process.exit(1);
}

console.log('\nProduction site serves all checked pages.');
