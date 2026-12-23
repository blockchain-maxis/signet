import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkSep55, repoFromMeta } from './sep55';

const HASH = 'a'.repeat(64);
const meta = { source_repo: 'github:owner/repo' };
const answer = (status: number, body: unknown = {}) =>
  (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;

test('reads the repository from meta', () => {
  assert.equal(repoFromMeta('https://github.com/owner/repo.git'), 'owner/repo');
  assert.equal(repoFromMeta('github:owner/repo/../x'), null);
  assert.equal(repoFromMeta(undefined), null);
});

test("maps GitHub's answers to verdicts", async () => {
  const run = (fetcher: typeof fetch) => checkSep55(HASH, meta, { fetcher });
  assert.equal((await run(answer(200, { attestations: [{}] }))).verdict, 'attested');
  assert.equal((await run(answer(200, { attestations: [] }))).verdict, 'unreproducible');
  assert.equal((await run(answer(404))).verdict, 'unreproducible');
  assert.equal((await run(answer(429))).verdict, 'unknown');
  assert.equal((await checkSep55(HASH, {})).verdict, 'unreproducible');
});
