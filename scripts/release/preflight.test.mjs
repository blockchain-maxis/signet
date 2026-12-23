import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runPreflight } from './preflight.mjs';

function makeDeps(overrides = {}) {
  return {
    root: '/repo',
    lsRemote: () => '',
    fetch: async () => ({ status: 200, ok: true, json: async () => ({ version: '0.0.9' }) }),
    listNpmPackages: () => ['/repo/cli/npm/cli/package.json', '/repo/cli/npm/cli-linux-x64/package.json'],
    readFile: (p) => {
      if (p.endsWith('CHANGELOG.md')) return '# Changelog\n\n## 0.1.0 - 2026-12-22\n- Initial CLI release\n';
      return JSON.stringify({ name: '@signet/cli', version: '0.0.0' });
    },
    ...overrides,
  };
}

test('happy path prints git tag and git push commands', async () => {
  const res = await runPreflight('cli-v0.1.0', makeDeps());
  assert.equal(res.ok, true);
  assert.equal(res.version, '0.1.0');
  assert.deepEqual(res.commands, [
    'git tag -a cli-v0.1.0 -m "cli-v0.1.0"',
    'git push origin cli-v0.1.0',
  ]);
});

test('404 from npm registry passes (never published)', async () => {
  const res = await runPreflight(
    'cli-v0.1.0',
    makeDeps({ fetch: async () => ({ status: 404, ok: false, json: async () => ({}) }) }),
  );
  assert.equal(res.ok, true);
});

test('invalid tag format fails', async () => {
  const res = await runPreflight('v0.1.0', makeDeps());
  assert.equal(res.ok, false);
  assert.match(res.error, /Invalid tag/);
});

test('existing tag on origin fails', async () => {
  const res = await runPreflight(
    'cli-v0.1.0',
    makeDeps({ lsRemote: () => 'abc123\trefs/tags/cli-v0.1.0\n' }),
  );
  assert.equal(res.ok, false);
  assert.match(res.error, /already exists/);
});

test('version not greater than npm latest fails', async () => {
  const res = await runPreflight(
    'cli-v0.1.0',
    makeDeps({ fetch: async () => ({ status: 200, ok: true, json: async () => ({ version: '0.1.0' }) }) }),
  );
  assert.equal(res.ok, false);
  assert.match(res.error, /must be greater/);
});

test('missing CHANGELOG.md section fails', async () => {
  const res = await runPreflight(
    'cli-v0.1.0',
    makeDeps({
      readFile: (p) =>
        p.endsWith('CHANGELOG.md')
          ? '# Changelog\n\n## 0.0.1\n'
          : JSON.stringify({ version: '0.0.0' }),
    }),
  );
  assert.equal(res.ok, false);
  assert.match(res.error, /CHANGELOG\.md/);
});

test('non-0.0.0 staged package.json fails', async () => {
  const res = await runPreflight(
    'cli-v0.1.0',
    makeDeps({
      readFile: (p) =>
        p.endsWith('CHANGELOG.md')
          ? '# Changelog\n\n## 0.1.0\n'
          : JSON.stringify({ version: '0.1.0' }),
    }),
  );
  assert.equal(res.ok, false);
  assert.match(res.error, /0\.0\.0/);
});
