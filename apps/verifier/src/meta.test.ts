import { test } from 'node:test';
import assert from 'node:assert/strict';
import { xdr } from '@stellar/stellar-sdk';
import { readBuildMeta, MAX_META_VALUE_LEN } from './meta.ts';

function leb128(value: number): number[] {
  const bytes: number[] = [];
  do {
    const low = value & 0x7f;
    value >>>= 7;
    bytes.push(value === 0 ? low : low | 0x80);
  } while (value !== 0);
  return bytes;
}

function customSection(name: string, payload: Uint8Array): number[] {
  const nameBytes = [...new TextEncoder().encode(name)];
  const body = [...leb128(nameBytes.length), ...nameBytes, ...payload];
  return [0, ...leb128(body.length), ...body];
}

function moduleWith(...sections: number[][]): Uint8Array {
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...sections.flat()]);
}

function metaEntry(key: string, val: string): Uint8Array {
  return xdr.ScMetaEntry.scMetaV0(
    new xdr.ScMetaV0({ key: Buffer.from(key), val: Buffer.from(val) }),
  ).toXDR();
}

function buildModule(pairs: Array<[string, string]>): Uint8Array {
  const payload = new Uint8Array(Buffer.concat(pairs.map(([k, v]) => metaEntry(k, v))));
  return moduleWith(customSection('contractmetav0', payload));
}

const VALID_DIGEST = 'a'.repeat(64);
const VALID_IMG = `ghcr.io/stellar/stellar-cli@sha256:${VALID_DIGEST}`;

test('reads every contractmetav0 section as one stream, as SEP-46 requires', () => {
  // The SDK's section, then the one `stellar contract build` appends.
  const meta = readBuildMeta(
    moduleWith(
      customSection('contractmetav0', metaEntry('rsver', '1.100.1')),
      customSection(
        'contractmetav0',
        Buffer.concat([
          metaEntry('cliver', '30.1.0'),
          metaEntry('bldimg', VALID_IMG),
          metaEntry('source_sha256', VALID_DIGEST),
        ]),
      ),
    ),
  );
  assert.deepEqual(meta.problems, []);
  assert.deepEqual(meta.toolchain, { rsver: '1.100.1', cliver: '30.1.0' });
  assert.equal(meta.sep58.bldimg, VALID_IMG);
  assert.equal(meta.sep58.sourceSha256, VALID_DIGEST);
  assert.deepEqual(
    meta.entries.map(([key]) => key),
    ['rsver', 'cliver', 'bldimg', 'source_sha256'],
  );
});

test('parses a full SEP-58 Appendix A style meta list in order', () => {
  const wasm = buildModule([
    ['rsver', '1.91.1'],
    ['rssdkver', '26.1.0#abcdef'],
    ['cliver', '25.2.0'],
    ['bldimg', VALID_IMG],
    ['bldopt', '--release'],
    ['bldopt', '--optimize'],
    ['bldarg', 'contract'],
    ['bldarg', 'build'],
    ['source_uri', 'https://github.com/stellar/soroban-examples/archive/refs/tags/v1.0.0.tar.gz'],
    ['source_sha256', VALID_DIGEST],
    ['source_repo', 'github:stellar/soroban-examples'],
    ['home_domain', 'example.org'],
  ]);

  const meta = readBuildMeta(wasm);
  assert.deepEqual(meta.problems, []);
  assert.equal(meta.sep58.bldimg, VALID_IMG);
  assert.deepEqual(meta.sep58.bldopt, ['--release', '--optimize']);
  assert.deepEqual(meta.sep58.bldarg, ['contract', 'build']);
  assert.equal(
    meta.sep58.sourceUri,
    'https://github.com/stellar/soroban-examples/archive/refs/tags/v1.0.0.tar.gz',
  );
  assert.equal(meta.sep58.sourceSha256, VALID_DIGEST);
  assert.deepEqual(meta.sep55.sourceRepo, {
    host: 'github',
    owner: 'stellar',
    repo: 'soroban-examples',
  });
  assert.equal(meta.sep55.homeDomain, 'example.org');
  assert.deepEqual(meta.toolchain, {
    rsver: '1.91.1',
    rssdkver: '26.1.0#abcdef',
    cliver: '25.2.0',
  });
  assert.equal(meta.entries.length, 12);
});

test('bldimg without a registry host is recorded as a problem, not a value', () => {
  const wasm = buildModule([['bldimg', `stellar/stellar-cli@sha256:${VALID_DIGEST}`]]);
  const meta = readBuildMeta(wasm);
  assert.equal(meta.sep58.bldimg, undefined);
  assert.equal(meta.problems.length, 1);
  assert.match(meta.problems[0]!, /bldimg/);
});

test('source_sha256 rejects uppercase and 63-char digests', () => {
  const upper = readBuildMeta(buildModule([['source_sha256', 'A'.repeat(64)]]));
  assert.equal(upper.sep58.sourceSha256, undefined);
  assert.equal(upper.problems.length, 1);

  const short = readBuildMeta(buildModule([['source_sha256', 'a'.repeat(63)]]));
  assert.equal(short.sep58.sourceSha256, undefined);
  assert.equal(short.problems.length, 1);
});

test('source_repo=gitlab:x/y is reported as unsupported', () => {
  const meta = readBuildMeta(buildModule([['source_repo', 'gitlab:x/y']]));
  assert.equal(meta.sep55.sourceRepo, undefined);
  assert.equal(meta.problems.length, 1);
  assert.match(meta.problems[0]!, /unsupported/i);
});

test('a wasm with no contractmetav0 returns empty fields without throwing', () => {
  const meta = readBuildMeta(moduleWith());
  assert.deepEqual(meta, {
    sep58: { bldopt: [], bldarg: [] },
    sep55: {},
    toolchain: {},
    entries: [],
    problems: [],
  });
});

test('control characters and oversized values are rejected', () => {
  const ctrl = readBuildMeta(buildModule([['bldarg', 'bad\narg']]));
  assert.deepEqual(ctrl.sep58.bldarg, []);
  assert.deepEqual(ctrl.entries, []);
  assert.equal(ctrl.problems.length, 1);
  assert.match(ctrl.problems[0]!, /control/);

  const huge = readBuildMeta(buildModule([['bldarg', 'x'.repeat(MAX_META_VALUE_LEN + 1)]]));
  assert.deepEqual(huge.sep58.bldarg, []);
  assert.deepEqual(huge.entries, []);
  assert.equal(huge.problems.length, 1);
  assert.match(huge.problems[0]!, /max length/);
});
