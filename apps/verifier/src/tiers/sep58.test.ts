import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { SOURCE_SLUGS, SourceError } from '../source/archive.ts';
import { configureFakeEngine, fakeEngineLog, installFakeEngine } from './fake-engine.ts';
import {
  buildArgv,
  metaArgs,
  rebuildSep58,
  SEP58_SLUGS,
  type RebuildConfig,
  type RebuildMeta,
} from './sep58.ts';

const IMG = 'docker.io/stellar/stellar-cli@sha256:' + 'a'.repeat(64);
const SRC_SHA = 'b'.repeat(64);
const WASM = 'the deployed wasm';
const DEPLOYED = new TextEncoder().encode(WASM);
const WASM_HASH = createHash('sha256').update(WASM).digest('hex');
const OUT = 'target/wasm32v1-none/release/token.wasm';

let work: string;
let engineDir: string;
let sourceDir: string;
let cleanedUp: number;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), 'sep58-'));
  engineDir = join(work, 'bin');
  sourceDir = join(work, 'src');
  await mkdir(engineDir);
  await mkdir(sourceDir);
  await installFakeEngine(engineDir);
  cleanedUp = 0;
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

const configure = (cfg: Record<string, unknown>) => configureFakeEngine(engineDir, cfg);
const engineLog = () => fakeEngineLog(engineDir);

function meta(
  over: Partial<RebuildMeta['sep58']> = {},
  entries?: RebuildMeta['entries'],
): RebuildMeta {
  return {
    sep58: { bldimg: IMG, bldopt: ['--optimize'], bldarg: [], sourceSha256: SRC_SHA, ...over },
    entries: entries ?? [
      ['rsver', '1.84.0'],
      ['bldimg', IMG],
      ['bldopt', '--optimize'],
      ['source_sha256', SRC_SHA],
      ['source_repo', 'github:acme/token'],
      ['custom', 'from contractmeta!'],
    ],
  };
}

function config(over: Partial<RebuildConfig> = {}): RebuildConfig {
  return {
    engine: 'docker',
    env: {
      PATH: `${engineDir}:${process.env.PATH ?? ''}`,
      SIGNET_SECRET_KEY: 'S-should-never-reach-the-engine',
    },
    fetchSource: async () => ({
      dir: sourceDir,
      cleanup: async () => {
        cleanedUp++;
      },
    }),
    ...over,
  };
}

test('no SEP-58 meta is Unreproducible without touching the engine', async () => {
  const out = await rebuildSep58(
    DEPLOYED,
    meta({ bldimg: undefined, sourceSha256: undefined }),
    config(),
  );
  assert.equal(out.verdict, 'Unreproducible');
  assert.equal(out.verdict === 'Unreproducible' && out.slug, SEP58_SLUGS.noMeta);
  assert.deepEqual(await engineLog(), []);
});

test('bldimg without source_sha256, or the reverse, is meta incomplete', async () => {
  for (const over of [{ sourceSha256: undefined }, { bldimg: undefined }]) {
    const out = await rebuildSep58(DEPLOYED, meta(over), config());
    assert.equal(out.verdict === 'Unreproducible' && out.slug, SEP58_SLUGS.metaIncomplete);
  }
  assert.deepEqual(await engineLog(), []);
});

test('an image the allowlist refuses never reaches the engine', async () => {
  const out = await rebuildSep58(DEPLOYED, meta(), config({ imageAllowed: () => false }));
  assert.equal(out.verdict === 'Unreproducible' && out.slug, SEP58_SLUGS.imageNotAllowed);
  assert.deepEqual(await engineLog(), []);
});

test('default #1151 allowlist refuses disallowed image or arguments before any engine command', async () => {
  const badImage = await rebuildSep58(
    DEPLOYED,
    meta({ bldimg: 'docker.io/evil/stellar-cli@sha256:' + 'a'.repeat(64) }),
    config(),
  );
  assert.equal(
    badImage.verdict === 'Unreproducible' && badImage.slug,
    SEP58_SLUGS.imageNotAllowed,
  );

  const badArg = await rebuildSep58(
    DEPLOYED,
    meta({ bldarg: ['contract', 'deploy'] }),
    config(),
  );
  assert.equal(
    badArg.verdict === 'Unreproducible' && badArg.slug,
    SEP58_SLUGS.argumentsNotAllowed,
  );

  const badOpt = await rebuildSep58(
    DEPLOYED,
    meta({ bldopt: ['--out-dir=/tmp', '--locked'] }),
    config(),
  );
  assert.equal(
    badOpt.verdict === 'Unreproducible' && badOpt.slug,
    SEP58_SLUGS.argumentsNotAllowed,
  );

  assert.deepEqual(await engineLog(), []);
});

test('a multi-arch manifest list is refused before pulling or running', async () => {
  await configure({
    manifestMediaType: 'application/vnd.docker.distribution.manifest.list.v2+json',
  });
  const out = await rebuildSep58(DEPLOYED, meta(), config());
  assert.equal(out.verdict === 'Unreproducible' && out.slug, SEP58_SLUGS.imageNotAllowed);
  assert.deepEqual(
    (await engineLog()).map((l) => l.args[0]),
    ['info', 'buildx'],
  );
});

test('a missing engine or a stopped daemon is a verifier Error, not a verdict', async () => {
  const missing = await rebuildSep58(DEPLOYED, meta(), config({ engine: 'signet-no-such-engine' }));
  assert.equal(missing.verdict, 'Error');
  assert.match(missing.verdict === 'Error' ? missing.message : '', /not installed/);

  await configure({ info: 1 });
  const down = await rebuildSep58(DEPLOYED, meta(), config());
  assert.equal(down.verdict, 'Error');
  assert.match(down.verdict === 'Error' ? down.message : '', /not running/);
  assert.equal(cleanedUp, 0);
});

test('an image that will not pull is image unavailable', async () => {
  await configure({ pull: 1 });
  const out = await rebuildSep58(DEPLOYED, meta(), config());
  assert.equal(out.verdict === 'Unreproducible' && out.slug, SEP58_SLUGS.imageUnavailable);
  assert.match(out.evidence.stderrTail ?? '', /manifest unknown/);
});

test('a rebuild that matches is Verified, built from one argv with the image toolchain', async () => {
  await configure({ outputs: { [OUT]: WASM, 'target/wasm32v1-none/release/other.wasm': 'x' } });
  const out = await rebuildSep58(DEPLOYED, meta(), config());
  assert.equal(out.verdict, 'Verified');
  assert.equal(out.evidence.matched, OUT);
  assert.equal(out.evidence.toolchain, '1.84.0-x86_64-unknown-linux-gnu');
  assert.equal(cleanedUp, 1);

  const log = await engineLog();
  assert.deepEqual(
    log.map((l) => l.args[0]),
    ['info', 'buildx', 'pull', 'run', 'run'],
  );
  assert.deepEqual(log[3]?.args, ['run', '--rm', '--entrypoint', 'rustup', IMG, 'default']);
  const build = log[4]?.args ?? [];
  const name = build[build.indexOf('--name') + 1] ?? '';
  assert.match(name, /^signet-rebuild-[0-9a-f]{16}$/);
  assert.deepEqual(build, [
    'run',
    '--rm',
    '--name',
    name,
    '-v',
    `${sourceDir}:/source`,
    '-e',
    'RUSTUP_TOOLCHAIN=1.84.0-x86_64-unknown-linux-gnu',
    IMG,
    'contract',
    'build',
    '--optimize',
    '--meta',
    `bldimg=${IMG}`,
    '--meta',
    'bldopt=--optimize',
    '--meta',
    `source_sha256=${SRC_SHA}`,
    '--meta',
    'source_repo=github:acme/token',
  ]);
  // The engine sees PATH and nothing else of the worker's environment.
  for (const entry of log)
    assert.deepEqual(
      entry.env.filter((k) => k.startsWith('SIGNET')),
      [],
    );
});

test('bldarg replaces the default build command and a value is never split', () => {
  const argv = buildArgv({
    name: 'n',
    sourceDir: '/s',
    toolchain: 'stable',
    meta: meta({ bldarg: ['contract', 'build', '--package', 'token'] }, [
      ['home_domain', 'a b; rm -rf / $(id)'],
    ]),
    sandboxFlags: ['--network', 'none'],
  });
  assert.deepEqual(argv.slice(0, 6), ['run', '--rm', '--name', 'n', '--network', 'none']);
  assert.deepEqual(argv.slice(argv.indexOf(IMG) + 1), [
    'contract',
    'build',
    '--package',
    'token',
    '--optimize',
    '--meta',
    'home_domain=a b; rm -rf / $(id)',
  ]);
});

test('meta passed back keeps on-wasm order and repeats, and drops what stellar-cli and the SDK write', () => {
  assert.deepEqual(
    metaArgs([
      ['source_repo', 'github:a/b'],
      ['cliver', '23.0.0'],
      ['bldarg', 'contract'],
      ['rssdkver', '22.0.0'],
      ['bldarg', 'build'],
      ['bldopt', '--optimize'],
      ['bldimg', IMG],
    ]),
    [
      '--meta',
      'source_repo=github:a/b',
      '--meta',
      'bldarg=contract',
      '--meta',
      'bldarg=build',
      '--meta',
      'bldopt=--optimize',
      '--meta',
      `bldimg=${IMG}`,
    ],
  );
});

test('a rebuild that differs is Mismatch with both hashes and the meta diff', async () => {
  await configure({ outputs: { [OUT]: 'a different build' } });
  const out = await rebuildSep58(
    DEPLOYED,
    meta(),
    config({
      readMeta: () => ({ sep58: { bldopt: [], bldarg: [] }, entries: [['rsver', '1.85.0']] }),
    }),
  );
  assert.equal(out.verdict, 'Mismatch');
  assert.equal(out.verdict === 'Mismatch' && out.slug, SEP58_SLUGS.rebuiltHashDiffers);
  assert.equal(out.evidence.expectedHash, WASM_HASH);
  assert.equal(
    out.evidence.rebuilt?.[OUT],
    createHash('sha256').update('a different build').digest('hex'),
  );
  assert.deepEqual(
    out.evidence.metaDiff?.find((d) => d.key === 'rsver'),
    { key: 'rsver', deployed: '1.84.0', rebuilt: '1.85.0' },
  );
  assert.equal(cleanedUp, 1);
});

test('a failed build is build_failed with the tail of stderr', async () => {
  await configure({ build: 'fail' });
  const out = await rebuildSep58(DEPLOYED, meta(), config());
  assert.equal(out.verdict === 'Unreproducible' && out.slug, SEP58_SLUGS.buildFailed);
  assert.match(out.evidence.stderrTail ?? '', /E0425/);
  assert.equal(cleanedUp, 1);
});

test('a build that writes no wasm is build_failed', async () => {
  const out = await rebuildSep58(DEPLOYED, meta(), config());
  assert.equal(out.verdict === 'Unreproducible' && out.slug, SEP58_SLUGS.buildFailed);
  assert.match(out.evidence.stderrTail ?? '', /no \.wasm/);
});

test('a build past the timeout is killed by name and is build_timed_out', async () => {
  await configure({ build: 'hang' });
  const out = await rebuildSep58(DEPLOYED, meta(), config({ rebuildTimeoutMs: 1000 }));
  assert.equal(out.verdict === 'Unreproducible' && out.slug, SEP58_SLUGS.buildTimedOut);
  const log = await engineLog();
  const build = log.find((l) => l.args[0] === 'run' && l.args.includes('--name'))?.args ?? [];
  const name = build[build.indexOf('--name') + 1];
  assert.deepEqual(log.at(-1)?.args, ['kill', name]);
  assert.equal(cleanedUp, 1);
});

test("a source that is refused keeps the source's own slug", async () => {
  for (const slug of Object.values(SOURCE_SLUGS)) {
    const out = await rebuildSep58(
      DEPLOYED,
      meta(),
      config({
        fetchSource: async () => {
          throw new SourceError(slug, 'refused');
        },
      }),
    );
    assert.equal(out.verdict === 'Unreproducible' && out.slug, slug);
    assert.equal(out.evidence.stderrTail, 'refused');
  }
});

test('a source that will not fetch or verify is source_unavailable', async () => {
  const out = await rebuildSep58(
    DEPLOYED,
    meta(),
    config({
      fetchSource: async () => {
        throw new Error('source_sha256 does not match the archive');
      },
    }),
  );
  assert.equal(out.verdict === 'Unreproducible' && out.slug, SEP58_SLUGS.sourceUnavailable);
  assert.match(out.evidence.stderrTail ?? '', /does not match/);
  assert.equal(
    (await engineLog()).some((l) => l.args.includes('--name')),
    false,
  );
});
