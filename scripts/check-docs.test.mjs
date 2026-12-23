// Runs scripts/check-docs.mjs against small temporary trees (CHECK_DOCS_ROOT)
// to pin the route check (d). Run with: node --test scripts/check-docs.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-docs.mjs');

const LIVE_SITE = (rows) =>
  [
    '# Fixture',
    '',
    '## Live site',
    '',
    '| URL | Description |',
    '|-----|-------------|',
    ...rows,
    '',
    '## Next',
    '',
  ].join('\n');

/** The pages and handlers of a minimal app, as paths under apps/web/app. */
const BASE_APP = [
  '(marketing)/page.tsx',
  'handles/page.tsx',
  'p/[handle]/page.tsx',
  'p/[handle]/contract/[address]/page.tsx',
  'p/[handle]/contract/[address]/activity/page.tsx',
  '(dashboard)/app/page.tsx',
  'api/v1/profiles/[handle]/wallets/route.ts',
  'api/health/route.ts',
];

const BASE_README = LIVE_SITE([
  '| `/` | Landing page |',
  '| `/handles` | Directory |',
  '| `/p/{handle}` | Profile |',
  '| `/p/{handle}/contract/{address}` | Contract page |',
]);

const BASE_API_V1 = '# API v1\n\n### `GET /api/v1/profiles/{handle}/wallets`\n';

/** Writes a tree and runs the check on it. `files` maps relative paths to contents. */
function runOn(t, { app = BASE_APP, readme = BASE_README, apiV1 = BASE_API_V1, docs = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-docs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = {
    'package.json': JSON.stringify({ name: 'fixture', scripts: {} }),
    '.env.example': '',
    'README.md': readme,
    'docs/API_V1.md': apiV1,
    ...Object.fromEntries(
      app.map((f) => [`apps/web/app/${f}`, 'export default function X() { return null; }\n']),
    ),
    ...docs,
  };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  const res = spawnSync(process.execPath, [SCRIPT], {
    env: { ...process.env, CHECK_DOCS_ROOT: root },
    encoding: 'utf8',
  });
  return { code: res.status, out: `${res.stdout}${res.stderr}` };
}

test('a tree whose docs and routes agree passes', (t) => {
  const { code, out } = runOn(t, {
    docs: {
      'docs/GUIDE.md': [
        '# Guide',
        '',
        'Open `/p/{handle}`, or `/p/aquawolf`, then `/p/{handle}/contract/{address}/activity`.',
        'The API lives under `/api/v1`, for example `GET /api/v1/profiles/<handle>/wallets?limit=5`.',
        'Wildcards and aliases: `/app/*`, `/@{handle}`, `/api/health`.',
        '',
        '```bash',
        'curl https://example.test/not/a/route # fences are not checked',
        '```',
        '',
      ].join('\n'),
    },
  });
  assert.equal(code, 0, out);
  assert.match(out, /docs check ok .* 8 routes, no drift/);
});

test('an undocumented page fails, naming the page and the README line', (t) => {
  const { code, out } = runOn(t, { app: [...BASE_APP, 'how-it-works/page.tsx'] });
  assert.equal(code, 1, out);
  assert.match(
    out,
    /README\.md:3: page \/how-it-works \(apps\/web\/app\/how-it-works\/page\.tsx\) is not in the "Live site" table/,
  );
});

test('allowlisted pages need no README row: the dashboard and the contract tabs', (t) => {
  // BASE_APP has /app and /p/{handle}/contract/{address}/activity, neither in the table.
  const { code, out } = runOn(t);
  assert.equal(code, 0, out);
});

test('a documented path with no route fails, as file:line', (t) => {
  const { code, out } = runOn(t, {
    docs: {
      'docs/GUIDE.md':
        '# Guide\n\nSee `/p/{handle}`.\nThen visit `/handle` and `GET /api/v1/profile/{handle}`.\n' +
        // A placeholder stands for a dynamic segment only, not for the literal `contract`.
        'Or `/p/{handle}/{page}`.\n',
    },
  });
  assert.equal(code, 1, out);
  assert.match(out, /docs\/GUIDE\.md:4: `\/handle` is not a route of apps\/web\/app/);
  assert.match(
    out,
    /docs\/GUIDE\.md:4: `GET \/api\/v1\/profile\/\{handle\}` is not a route of apps\/web\/app/,
  );
  assert.match(out, /docs\/GUIDE\.md:5: `\/p\/\{handle\}\/\{page\}` is not a route/);
  assert.doesNotMatch(out, /GUIDE\.md:3/);
});

test('an allowlisted planned path passes, and fails once its route exists', (t) => {
  const docs = { 'docs/GUIDE.md': '# Guide\n\nSoon: `/contract/{address}`.\n' };
  const planned = runOn(t, { docs });
  assert.equal(planned.code, 0, planned.out);

  const shipped = runOn(t, { docs, app: [...BASE_APP, 'contract/[address]/page.tsx'] });
  assert.equal(shipped.code, 1, shipped.out);
  assert.match(
    shipped.out,
    /PLANNED_ROUTES lists \/contract\/\{address\}, which apps\/web\/app\/contract\/\[address\]\/page\.tsx now serves/,
  );
});

test('route groups are dropped and dynamic segments map to {x}', (t) => {
  const app = [
    ...BASE_APP,
    '(docs)/docs/api/[operationId]/page.tsx',
    '(group)/(nested)/handles/top/page.tsx',
    'api/trpc/[trpc]/route.ts',
    'files/[...path]/route.ts',
    '_private/page.tsx',
  ];
  const { code, out } = runOn(t, {
    app,
    readme: LIVE_SITE([
      '| `/` | Landing |',
      '| `/handles` | Directory |',
      '| `/handles/top` | Top handles, from two nested groups |',
      '| `/p/{handle}` | Profile |',
      '| `/p/{handle}/contract/{address}` | Contract page |',
    ]),
    docs: {
      'docs/GUIDE.md':
        '# Guide\n\nRead `/docs/api/{operationId}`, call `/api/trpc/{trpc}` and fetch `/files/a/b/c.txt`.\n',
    },
  });
  assert.equal(code, 0, out);
  // The private folder is not a route; citing it fails.
  const priv = runOn(t, { app, docs: { 'docs/GUIDE.md': '# Guide\n\n`/_private`\n' } });
  assert.match(priv.out, /`\/_private` is not a route/);
});

test('a v1 route not named in docs/API_V1.md fails', (t) => {
  const { code, out } = runOn(t, { app: [...BASE_APP, 'api/v1/registry/count/route.ts'] });
  assert.equal(code, 1, out);
  assert.match(
    out,
    /docs\/API_V1\.md: v1 route \/api\/v1\/registry\/count \(apps\/web\/app\/api\/v1\/registry\/count\/route\.ts\) is not named/,
  );
});

test('ISSUES.md and CHANGELOG.md are exempt from the path check', (t) => {
  const stale = '# Old\n\nWe used to serve `/api/auth/challenge`.\n';
  const { code, out } = runOn(t, { docs: { 'ISSUES.md': stale, 'CHANGELOG.md': stale } });
  assert.equal(code, 0, out);
});

test('the real repository passes in well under 60 s', () => {
  const start = Date.now();
  const res = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, CHECK_DOCS_ROOT: '' },
  });
  assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
  assert.ok(Date.now() - start < 60_000);
});
