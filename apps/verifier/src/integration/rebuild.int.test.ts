import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readBuildMeta } from '../meta.js';
import { rebuildSep58, SEP58_SLUGS, type RebuildConfig, type Sep58Meta } from '../tiers/sep58.js';

// A real rebuild in the pinned stellar-cli image (#1157). Needs docker with
// buildx, and the network for the image and the crates.
const skip = process.env.VERIFIER_INTEGRATION !== '1' && 'set VERIFIER_INTEGRATION=1';

const exec = promisify(execFile);
const FIXTURE = fileURLToPath(new URL('../../test/fixture-contract/', import.meta.url));
const ENGINE = process.env.VERIFIER_CONTAINER_ENGINE ?? 'docker';

let work: string;
let wasm: Buffer;
let config: RebuildConfig;
let engineLog: string;

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const engineCalls = async () => (await readFile(engineLog, 'utf8')).split('\n').filter(Boolean);

/**
 * Looks the source up as `VERIFIER_ARCHIVE_DIR/<sha256>.tar.gz`, the layout
 * #1149 specifies. Only fit for the archive committed here: replace it with
 * #1149's `obtainSource`, which guards against hostile archives.
 */
function archiveSource(archiveDir: string, image: string): RebuildConfig['fetchSource'] {
  return async (meta: Sep58Meta) => {
    const archive = join(archiveDir, `${meta.sourceSha256}.tar.gz`);
    assert.equal(sha256(await readFile(archive)), meta.sourceSha256);
    const job = await mkdtemp(join(work, 'job-'));
    await exec('tar', ['-xzf', archive, '-C', job]);
    const dir = join(job, 'fixture');
    // The image runs as its own user, which has to create target/ in here.
    await exec('chmod', ['-R', 'a+rwX', dir]);
    return {
      dir,
      // That user owns target/, so only a container can remove it.
      cleanup: async () => {
        const mount = `${dir}:/source`;
        await exec(ENGINE, ['run', '--rm', '--entrypoint', 'rm', '-v', mount, image, '-rf', '/source/target']);
      },
    };
  };
}

/** `[start, end)` of the code section's contents. */
function codeSection(bytes: Uint8Array): [number, number] {
  let pos = 8;
  while (pos < bytes.length) {
    const id = bytes[pos++];
    let size = 0;
    let shift = 0;
    let byte: number;
    do {
      byte = bytes[pos++]!;
      size += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    } while (byte & 0x80);
    if (id === 10) return [pos, pos + size];
    pos += size;
  }
  throw new Error('no code section');
}

before(async () => {
  if (skip) return;
  work = await mkdtemp(join(tmpdir(), 'signet-rebuild-int-'));
  wasm = await readFile(join(FIXTURE, 'fixture.wasm'));

  const archiveDir = process.env.VERIFIER_ARCHIVE_DIR ?? join(work, 'archives');
  if (!process.env.VERIFIER_ARCHIVE_DIR) {
    const committed = join(FIXTURE, 'fixture.tar.gz');
    await mkdir(archiveDir);
    await copyFile(committed, join(archiveDir, `${sha256(await readFile(committed))}.tar.gz`));
  }

  // The real engine behind a shim that records each call.
  engineLog = join(work, 'engine.log');
  const engine = join(work, 'engine');
  await writeFile(engine, `#!/bin/sh\necho "$*" >> '${engineLog}'\nexec '${ENGINE}' "$@"\n`);
  await chmod(engine, 0o755);

  const image = readBuildMeta(wasm).sep58.bldimg;
  assert.ok(image, 'fixture.wasm records its bldimg');
  config = { engine, fetchSource: archiveSource(archiveDir, image), readMeta: readBuildMeta };
});

beforeEach(async () => {
  if (!skip) await writeFile(engineLog, '');
});

after(async () => {
  if (work) await rm(work, { recursive: true, force: true });
});

test('the fixture rebuilds to the same bytes', { skip }, async () => {
  const outcome = await rebuildSep58(wasm, readBuildMeta(wasm), config);
  assert.equal(outcome.verdict, 'Verified', JSON.stringify(outcome, null, 2));
  assert.equal(outcome.evidence.expectedHash, sha256(wasm));
  assert.ok((await engineCalls()).some((call) => call.includes(' contract build ')));
});

test('one changed code byte is a Mismatch', { skip }, async () => {
  const changed = Buffer.from(wasm);
  const [start, end] = codeSection(changed);
  const at = Math.floor((start + end) / 2);
  changed[at] = changed[at]! ^ 1;

  const outcome = await rebuildSep58(changed, readBuildMeta(changed), config);
  assert.equal(outcome.verdict, 'Mismatch', JSON.stringify(outcome, null, 2));
  assert.equal(outcome.slug, SEP58_SLUGS.rebuiltHashDiffers);
  assert.equal(outcome.evidence.expectedHash, sha256(changed));
  assert.deepEqual(Object.values(outcome.evidence.rebuilt ?? {}), [sha256(wasm)]);
  assert.deepEqual(outcome.evidence.metaDiff, []);
});

test('an image outside the allowlist is refused before the engine runs', { skip }, async () => {
  // Same length, so the section framing stays valid.
  const from = Buffer.from('docker.io/stellar/stellar-cli@');
  const to = Buffer.from('docker.io/attacker/evil-image@');
  assert.equal(from.length, to.length);
  const evil = Buffer.from(wasm);
  const at = evil.indexOf(from);
  assert.ok(at > 0);
  to.copy(evil, at);

  const meta = readBuildMeta(evil);
  assert.match(meta.sep58.bldimg ?? '', /^docker\.io\/attacker\/evil-image@sha256:/);
  const outcome = await rebuildSep58(evil, meta, config);
  assert.equal(outcome.verdict, 'Unreproducible');
  assert.equal(outcome.slug, SEP58_SLUGS.imageNotAllowed);
  assert.deepEqual(await engineCalls(), []);
});
