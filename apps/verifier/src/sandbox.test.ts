import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildArgs, fetchArgs } from './sandbox';

const spec = {
  image: 'img@sha256:1',
  sourceDir: '/jobs/1/src',
  cargoVolume: 'cargo-1',
  uid: 1000,
  gid: 1000,
};

test('cuts the network for the build only', () => {
  assert.ok(buildArgs(spec, ['contract', 'build']).includes('--network=none'));
  assert.ok(!fetchArgs(spec).includes('--network=none'));
  for (const args of [fetchArgs(spec), buildArgs(spec, [])]) {
    assert.ok(args.includes('--cap-drop=ALL'));
    assert.equal(
      args.filter((a) => a.startsWith('--env=')).join(' '),
      args.includes('--network=none')
        ? '--env=CARGO_HOME=/cargo --env=CARGO_NET_OFFLINE=true'
        : '--env=CARGO_HOME=/cargo',
    );
  }
});

test('refuses root and dangerous mounts', () => {
  assert.throws(() => fetchArgs({ ...spec, uid: 0 }));
  assert.throws(() => fetchArgs({ ...spec, sourceDir: '/var/run/docker.sock' }));
  assert.throws(() => fetchArgs({ ...spec, sourceDir: '/a:/host:rw' }));
});
