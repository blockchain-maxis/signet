import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import {
  buildArgv,
  metaArgs,
  rebuildSep58,
  SEP58_SLUGS,
  type RebuildConfig,
  type RebuildMeta,
} from './sep58.ts';

// A fake container engine. It logs every argv (and the environment it was
// given) to log.ndjson and follows config.json, both next to the script. The
// build step writes config.outputs under the mounted source.
const FAKE_ENGINE = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const dir = path.dirname(process.argv[1]);
const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'log.ndjson'), JSON.stringify({ args, env: Object.keys(process.env).sort() }) + '\\n');
const exit = (code, err) => { if (err) process.stderr.write(err); process.exit(code); };
if (args[0] === 'info') exit(cfg.info ?? 0, 'Cannot connect to the Docker daemon');
if (args[0] === 'pull') exit(cfg.pull ?? 0, 'manifest unknown');
if (args[0] === 'kill') exit(0);
if (args[0] === 'run' && args.includes('--entrypoint')) {
  process.stdout.write(cfg.toolchain ?? '1.84.0-x86_64-unknown-linux-gnu (default)\\n');
  exit(cfg.toolchain === '' ? 1 : 0);
}
if (args[0] === 'run') {
  if (cfg.build === 'hang') { setInterval(() => {}, 1000); return; }
  if (cfg.build === 'fail') exit(101, 'error[E0425]: cannot find value');
  const mount = args[args.indexOf('-v') + 1];
  const src = mount.slice(0, mount.lastIndexOf(':/source'));
  for (const [rel, body] of Object.entries(cfg.outputs ?? {})) {
    fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
    fs.writeFileSync(path.join(src, rel), body);
  }
  exit(0);
}
exit(2, 'unexpected ' + args.join(' '));
`;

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
  const engine = join(engineDir, 'docker');
  await writeFile(engine, FAKE_ENGINE);
  await chmod(engine, 0o755);
  await configure({});
  cleanedUp = 0;
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

async function configure(cfg: Record<string, unknown>): Promise<void> {
  await writeFile(join(engineDir, 'config.json'), JSON.stringify(cfg));
}

async function engineLog(): Promise<{ args: string[]; env: string[] }[]> {
  try {
    const text = await readFile(join(engineDir, 'log.ndjson'), 'utf8');
    return text
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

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
    ['info', 'pull', 'run', 'run'],
  );
  assert.deepEqual(log[2]?.args, ['run', '--rm', '--entrypoint', 'rustup', IMG, 'default']);
  const build = log[3]?.args ?? [];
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
