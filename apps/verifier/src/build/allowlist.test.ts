import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBuildPlan } from './allowlist.ts';

const VALID_IMG = `docker.io/stellar/stellar-cli@sha256:${'a'.repeat(64)}`;
const SINGLE_ARCH = async () => 'application/vnd.docker.distribution.manifest.v2+json';

test('Appendix A style valid plan passes with no warnings', async () => {
  const res = await checkBuildPlan(
    {
      bldimg: VALID_IMG,
      bldarg: ['contract', 'build'],
      bldopt: ['--manifest-path=contracts/token/Cargo.toml', '--locked', '--optimize'],
    },
    {},
    { inspectMediaType: SINGLE_ARCH },
  );
  assert.deepEqual(res, { ok: true, warnings: [] });
});

test('non-allowlisted repository is refused', async () => {
  const res = await checkBuildPlan(
    { bldimg: `docker.io/evil/stellar-cli@sha256:${'b'.repeat(64)}` },
    {},
    { inspectMediaType: SINGLE_ARCH },
  );
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.reasonSlug, 'build_image_not_allowed');
});

test('tag without sha256 digest is refused', async () => {
  const res = await checkBuildPlan(
    { bldimg: 'docker.io/stellar/stellar-cli:26.0.0' },
    {},
    { inspectMediaType: SINGLE_ARCH },
  );
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.reasonSlug, 'build_image_not_allowed');
});

test('bldarg contract deploy is refused', async () => {
  const res = await checkBuildPlan(
    { bldimg: VALID_IMG, bldarg: ['contract', 'deploy'], bldopt: ['--locked'] },
    {},
    { inspectMediaType: SINGLE_ARCH },
  );
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.reasonSlug, 'build_arguments_not_allowed');
});

test('--manifest-path with .. traversal is refused', async () => {
  const res = await checkBuildPlan(
    { bldimg: VALID_IMG, bldopt: ['--manifest-path=../../etc/Cargo.toml', '--locked'] },
    {},
    { inspectMediaType: SINGLE_ARCH },
  );
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.reasonSlug, 'build_arguments_not_allowed');
});

test('--out-dir=/tmp is refused', async () => {
  const res = await checkBuildPlan(
    { bldimg: VALID_IMG, bldopt: ['--out-dir=/tmp', '--locked'] },
    {},
    { inspectMediaType: SINGLE_ARCH },
  );
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.reasonSlug, 'build_arguments_not_allowed');
});

test('missing --locked passes with a warning', async () => {
  const res = await checkBuildPlan(
    { bldimg: VALID_IMG, bldopt: ['--optimize'] },
    {},
    { inspectMediaType: SINGLE_ARCH },
  );
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.warnings.length, 1);
    assert.match(res.warnings[0]!, /--locked/);
  }
});

test('multi-arch manifest list media type is refused', async () => {
  const res = await checkBuildPlan(
    { bldimg: VALID_IMG, bldopt: ['--locked'] },
    {},
    { inspectMediaType: async () => 'application/vnd.docker.distribution.manifest.list.v2+json' },
  );
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.reasonSlug, 'build_image_not_allowed');
    assert.match(res.message, /manifest list/);
  }
});

test('--meta inside bldopt is refused without inspecting the image', async () => {
  let inspected = false;
  const res = await checkBuildPlan(
    { bldimg: VALID_IMG, bldopt: ['--meta=bldimg=evil', '--locked'] },
    {},
    {
      inspectMediaType: async () => {
        inspected = true;
        return 'application/vnd.docker.distribution.manifest.v2+json';
      },
    },
  );
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.reasonSlug, 'build_arguments_not_allowed');
  assert.equal(inspected, false);
});

test('custom imageAllowlist permits matching repository prefix', async () => {
  const ghcrImg = `ghcr.io/stellar/stellar-cli@sha256:${'c'.repeat(64)}`;
  const res = await checkBuildPlan(
    { bldimg: ghcrImg, bldopt: ['--locked'] },
    { imageAllowlist: ['ghcr.io/stellar/stellar-cli'] },
    { inspectMediaType: SINGLE_ARCH },
  );
  assert.deepEqual(res, { ok: true, warnings: [] });
});
