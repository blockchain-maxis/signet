import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';

import { bundleHash } from './canonical-bundle.mjs';

const root = new URL('../../../../sandbox/protocol/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8').replace(/\r\n/g, '\n');

test('the copy matches sandbox/protocol/check-bundle-hash.mjs', () => {
  const source = read('check-bundle-hash.mjs');
  const core = source.slice(
    source.indexOf('/** Parses JSON text'),
    source.indexOf('function check('),
  );
  const copy = readFileSync(new URL('./canonical-bundle.mjs', import.meta.url), 'utf8');
  assert.ok(copy.replace(/\r\n/g, '\n').includes(core.trimEnd()));
});

test('every version 2 vector hashes to its bundleHash', () => {
  const names = readdirSync(new URL('testdata/bundle-hash/', root)).filter((n) =>
    n.startsWith('v2-'),
  );
  assert.ok(names.length > 0);
  for (const name of names) {
    const text = read(`testdata/bundle-hash/${name}`);
    assert.equal(bundleHash(text), JSON.parse(text).bundleHash, name);
  }
});
