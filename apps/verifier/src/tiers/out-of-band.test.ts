import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { configureFakeEngine, fakeEngineLog, installFakeEngine } from './fake-engine.ts';
import {
  cliverWarning,
  codeloadUrl,
  OUT_OF_BAND_SLUGS,
  parseSubmission,
  verifyOutOfBand,
  type OutOfBandConfig,
  type Submission,
} from './out-of-band.ts';

const COMMIT = 'c'.repeat(40);
const IMG = 'docker.io/stellar/stellar-cli:23.0.0@sha256:' + 'a'.repeat(64);
const WASM = new TextEncoder().encode('an old deployed wasm');
const WASM_HASH = createHash('sha256').update(WASM).digest('hex');
const OUT = 'target/wasm32v1-none/release/token.wasm';
const CODELOAD = `https://codeload.github.com/acme/token/tar.gz/${COMMIT}`;

let work: string;
let engineDir: string;
let tarball: Uint8Array;
let downloads: string[];

/** A tarball shaped like codeload's: one top-level `<repo>-<commit>/` directory. */
async function makeTarball(topDir: string | undefined): Promise<Uint8Array> {
  const root = join(work, 'tar-' + (topDir ?? 'flat'));
  const tree = topDir ? join(root, topDir) : root;
  await mkdir(join(tree, 'src'), { recursive: true });
  await writeFile(join(tree, 'Cargo.toml'), '[package]\nname = "token"\n');
  await writeFile(join(tree, 'src', 'lib.rs'), '#![no_std]\n');
  const out = join(work, `${topDir ?? 'flat'}.tar.gz`);
  // Member names as codeload writes them: `<dir>/…`, with no leading `./`.
  execFileSync('tar', ['-czf', out, '-C', root, ...(topDir ? [topDir] : ['Cargo.toml', 'src'])]);
  return readFile(out);
}

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), 'oob-'));
  engineDir = join(work, 'bin');
  await mkdir(engineDir);
  await installFakeEngine(engineDir);
  tarball = await makeTarball(`token-${COMMIT}`);
  downloads = [];
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

function submission(over: Partial<Submission> = {}): Submission {
  return {
    wasmHash: WASM_HASH,
    source: { repo: 'github:acme/token', commit: COMMIT },
    build: { image: IMG, bldopt: ['--optimize'] },
    ...over,
  };
}

function config(over: Partial<OutOfBandConfig> = {}): OutOfBandConfig {
  return {
    engine: 'docker',
    env: { PATH: `${engineDir}:${process.env.PATH ?? ''}` },
    imageAllowed: () => true,
    download: async (url) => {
      downloads.push(url);
      return tarball;
    },
    ...over,
  };
}

test('a repo and commit download from codeload, unpack its one directory and verify', async () => {
  await configureFakeEngine(engineDir, { outputs: { [OUT]: 'an old deployed wasm' } });
  const out = await verifyOutOfBand(WASM, submission(), config(), [['cliver', '23.0.0#abc']]);
  assert.equal(out.tier, 'OutOfBand');
  assert.equal(out.verdict, 'Verified');
  assert.deepEqual(downloads, [CODELOAD]);
  assert.equal(out.evidence.sourceUri, CODELOAD);
  assert.equal(out.evidence.sourceSha256, createHash('sha256').update(tarball).digest('hex'));
  assert.deepEqual(out.evidence.warnings, []);
  const build = (await fakeEngineLog(engineDir)).find((c) => c.args.includes('--name'));
  // --strip-components=1 put the crate at the root of /source.
  assert.deepEqual(build?.mounted, ['Cargo.toml', 'src']);
});

test('nothing goes back through --meta beyond what the submission lists', async () => {
  await configureFakeEngine(engineDir, { outputs: { [OUT]: 'an old deployed wasm' } });
  await verifyOutOfBand(
    WASM,
    submission({
      build: {
        image: IMG,
        bldopt: ['--optimize'],
        meta: [
          ['home_domain', 'acme.org'],
          ['rsver', '1.79.0'],
        ],
      },
    }),
    config(),
    [['bldimg', 'never-passed-back']],
  );
  const build = (await fakeEngineLog(engineDir)).find((c) => c.args.includes('--name'))?.args ?? [];
  assert.deepEqual(build.slice(build.indexOf(IMG) + 1), [
    'contract',
    'build',
    '--optimize',
    '--meta',
    'home_domain=acme.org',
    '--meta',
    'rsver=1.79.0',
  ]);
});

test('an image outside the allowlist is refused before any download', async () => {
  const out = await verifyOutOfBand(WASM, submission(), config({ imageAllowed: () => false }));
  assert.equal(out.verdict === 'Unreproducible' && out.slug, OUT_OF_BAND_SLUGS.imageNotAllowed);
  assert.deepEqual(downloads, []);
  assert.deepEqual(await fakeEngineLog(engineDir), []);
});

test('an archive that does not hash to the submitted sha256 is refused before the build', async () => {
  const flat = await makeTarball(undefined);
  const out = await verifyOutOfBand(
    WASM,
    submission({
      source: { archiveUri: 'https://example.org/token.tar.gz', sha256: 'd'.repeat(64) },
    }),
    config({ download: async () => flat }),
  );
  assert.equal(
    out.verdict === 'Mismatch' && out.slug,
    OUT_OF_BAND_SLUGS.submittedSourceHashDiffers,
  );
  assert.equal(out.evidence.sourceSha256, createHash('sha256').update(flat).digest('hex'));
  assert.deepEqual(await fakeEngineLog(engineDir), []);
});

test('an archive that matches is unpacked as it is and rebuilt', async () => {
  const flat = await makeTarball(undefined);
  await configureFakeEngine(engineDir, { outputs: { [OUT]: 'an old deployed wasm' } });
  const sha256 = createHash('sha256').update(flat).digest('hex');
  const out = await verifyOutOfBand(
    WASM,
    submission({ source: { archiveUri: 'https://example.org/token.tar.gz', sha256 } }),
    config({ download: async () => flat }),
  );
  assert.equal(out.verdict, 'Verified');
  const build = (await fakeEngineLog(engineDir)).find((c) => c.args.includes('--name'));
  assert.deepEqual(build?.mounted, ['Cargo.toml', 'src']);
});

test('a rebuild that differs is submitted_rebuild_differs', async () => {
  await configureFakeEngine(engineDir, { outputs: { [OUT]: 'something else' } });
  const out = await verifyOutOfBand(WASM, submission(), config());
  assert.equal(out.verdict === 'Mismatch' && out.slug, OUT_OF_BAND_SLUGS.submittedRebuildDiffers);
  assert.equal(out.evidence.expectedHash, WASM_HASH);
});

test('a submission for another wasm is a verifier Error', async () => {
  const out = await verifyOutOfBand(WASM, submission({ wasmHash: 'e'.repeat(64) }), config());
  assert.equal(out.verdict, 'Error');
  assert.deepEqual(downloads, []);
});

test('a source that will not download is source_unavailable', async () => {
  const out = await verifyOutOfBand(
    WASM,
    submission(),
    config({
      download: async () => {
        throw new Error('GET 404');
      },
    }),
  );
  assert.equal(out.verdict === 'Unreproducible' && out.slug, OUT_OF_BAND_SLUGS.sourceUnavailable);
});

test('parseSubmission accepts both source shapes and refuses anything else', () => {
  assert.equal(parseSubmission(submission()).ok, true);
  assert.equal(
    parseSubmission(
      submission({ source: { archiveUri: 'https://x.org/a.tgz', sha256: 'a'.repeat(64) } }),
    ).ok,
    true,
  );
  const bad: unknown[] = [
    { ...submission(), extra: 1 },
    submission({ wasmHash: 'A'.repeat(64) }),
    submission({ source: { repo: 'github:acme/token', commit: 'c'.repeat(7) } }),
    submission({ source: { repo: 'gitlab:acme/token', commit: COMMIT } }),
    submission({ source: { archiveUri: 'http://x.org/a.tgz', sha256: 'a'.repeat(64) } }),
    {
      ...submission(),
      source: { repo: 'github:acme/token', commit: COMMIT, archiveUri: 'https://x.org' },
    },
    submission({ build: { image: IMG, bldopt: ['--optimize; curl x'] } }),
    submission({ build: { image: IMG, bldopt: ['-O'] } }),
    submission({ build: { image: IMG, bldopt: [], bldarg: ['a\nb'] } }),
    submission({
      build: { image: IMG, bldopt: [], meta: [['k', 'v', 'x']] as unknown as [string, string][] },
    }),
    null,
  ];
  for (const raw of bad) assert.equal(parseSubmission(raw).ok, false, JSON.stringify(raw));
});

test('codeload URLs and the cliver warning', () => {
  assert.equal(codeloadUrl('github:acme/token', COMMIT), CODELOAD);
  assert.equal(cliverWarning(IMG, '23.0.0#abc'), undefined);
  assert.equal(cliverWarning('stellar/stellar-cli:v23.0.0', '23.0.0'), undefined);
  assert.match(cliverWarning('stellar/stellar-cli:22.8.1', '23.0.0#abc') ?? '', /tagged 22\.8\.1/);
  assert.match(
    cliverWarning('stellar/stellar-cli@sha256:' + 'a'.repeat(64), '23.0.0') ?? '',
    /no tag/,
  );
  assert.equal(cliverWarning(IMG, undefined), undefined);
});
