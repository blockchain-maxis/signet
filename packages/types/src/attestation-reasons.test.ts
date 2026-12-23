import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  ATTESTATION_REASONS,
  reasonByCode,
  reasonBySlug,
} from './attestation-reasons.ts';

const here = dirname(fileURLToPath(import.meta.url));
const jsonPath = resolve(here, '../../contracts/attestation-registry/reasons.json');

test('ATTESTATION_REASONS matches reasons.json verbatim', async () => {
  const fromJson = JSON.parse(await readFile(jsonPath, 'utf8'));
  assert.deepEqual(ATTESTATION_REASONS, fromJson);
});

test('reasonByCode looks up known codes and returns undefined for 0 or unknown', () => {
  assert.equal(reasonByCode(0), undefined);
  assert.equal(reasonByCode(999), undefined);
  const r = reasonByCode(203);
  assert.ok(r);
  assert.equal(r.slug, 'build_image_not_allowed');
  assert.deepEqual(r.methods, ['Sep58Rebuild']);
});

test('reasonBySlug looks up known slugs and returns undefined for unknown', () => {
  assert.equal(reasonBySlug('does_not_exist'), undefined);
  const r = reasonBySlug('sep55_repo_mismatch');
  assert.ok(r);
  assert.equal(r.code, 302);
  assert.deepEqual(r.methods, ['Sep55Attestation']);
});

test('all codes and slugs are unique, non-zero, and snake_case', () => {
  const codes = new Set<number>();
  const slugs = new Set<string>();
  for (const r of ATTESTATION_REASONS) {
    assert.notEqual(r.code, 0);
    assert.equal(codes.has(r.code), false, `duplicate code ${r.code}`);
    assert.equal(slugs.has(r.slug), false, `duplicate slug ${r.slug}`);
    assert.match(r.slug, /^[a-z][a-z0-9_]*$/);
    codes.add(r.code);
    slugs.add(r.slug);
  }
});
