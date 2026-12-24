/**
 * @file apps/verifier/src/tiers/out-of-band.ts
 *
 * The out-of-band tier (#1153). Most deployed contracts predate SEP-58 and
 * carry no `bldimg` or `source_sha256`. Someone submits where the source is
 * and how it was built, and the verifier rebuilds it under the strict tier's
 * rules (#1150). A matching rebuild proves only that this source produces
 * these bytes, so the result is an `OutOfBand` verdict, never a SEP-58 one.
 *
 * Order of work:
 *
 *   1. The submission is validated (`parseSubmission`).
 *   2. The build image goes through the #1151 allowlist before anything is
 *      downloaded.
 *   3. The source is downloaded:
 *      - `{ archiveUri, sha256 }`: the bytes must hash to the submitted
 *        sha256, or the result is "submitted source hash differs";
 *      - `{ repo: "github:<owner>/<repo>", commit }`: the verifier downloads
 *        `https://codeload.github.com/<owner>/<repo>/tar.gz/<commit>` and
 *        records that URL as `source_uri` and the sha256 of the bytes it got
 *        as `source_sha256`. A codeload tarball has a single top-level
 *        directory, `<repo>-<commit>/` (checked against a real one), so it is
 *        unpacked with `--strip-components=1`.
 *   4. `rebuildSep58` runs with the submitted plan in place of on-wasm meta.
 *      Nothing is passed back through `--meta` beyond what the submission
 *      lists (`build.meta`).
 *
 * `stellar contract optimize` was common on old contracts, so `--optimize` is
 * an accepted `bldopt`. If the wasm carries `cliver`, an image tagged with the
 * same stellar-cli version gives the rebuilt meta a chance to be identical;
 * a different or unknown version is a warning in the evidence, not a refusal.
 *
 * Not here yet: the `signet-verifier submit` command and `POST /submissions`
 * need the server (#1155) and the job queue with its dedupe key (#1146).
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { rebuildSep58, type RebuildConfig, type RebuildMeta, type Sep58Evidence } from './sep58.ts';

export type SubmittedSource =
  { archiveUri: string; sha256: string } | { repo: string; commit: string };

export interface Submission {
  /** sha256 of the deployed wasm, lowercase hex. */
  wasmHash: string;
  source: SubmittedSource;
  build: {
    image: string;
    bldarg?: string[];
    bldopt: string[];
    /** Entries to pass back through `--meta`, in order. Nothing else is. */
    meta?: [string, string][];
  };
}

export const OUT_OF_BAND_SLUGS = {
  submittedRebuildDiffers: 'submitted_rebuild_differs',
  submittedSourceHashDiffers: 'submitted_source_hash_differs',
  imageNotAllowed: 'build_image_not_allowed',
  sourceUnavailable: 'source_unavailable',
} as const;

export interface OutOfBandEvidence extends Partial<Sep58Evidence> {
  sourceUri?: string;
  sourceSha256?: string;
  warnings: string[];
}

export type OutOfBandOutcome =
  | { tier: 'OutOfBand'; verdict: 'Verified'; evidence: OutOfBandEvidence }
  | {
      tier: 'OutOfBand';
      verdict: 'Mismatch' | 'Unreproducible';
      slug: string;
      evidence: OutOfBandEvidence;
    }
  | { tier: 'OutOfBand'; verdict: 'Error'; message: string; evidence: OutOfBandEvidence };

export interface OutOfBandConfig extends Omit<RebuildConfig, 'fetchSource' | 'imageAllowed'> {
  /** #1151 hook: whether the submitted image and arguments may be run. */
  imageAllowed: (build: Submission['build']) => boolean | Promise<boolean>;
  /** Downloads a URL. Defaults to `fetch`; tests stub it. */
  download?: (url: string) => Promise<Uint8Array>;
  /** Largest source archive accepted, in bytes. Defaults to 100 MiB. */
  maxArchiveBytes?: number;
}

const HEX64 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const GITHUB_REPO = /^github:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
// The same flag shape SEP-58 allows for `bldopt` (#1141): a long option with an optional value.
const LONG_FLAG = /^--[a-z0-9][a-z0-9-]*(=[^\s]*)?$/;
/** A plain argument: 1 to 256 characters, none of them a control character. */
function isPlainArg(v: string): boolean {
  if (v.length === 0 || v.length > 256) return false;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
  }
  return true;
}
const META_KEY = /^[A-Za-z0-9_]{1,64}$/;
const DEFAULT_MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function hasOnly(o: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(o).every((k) => keys.includes(k));
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Validates a submission. Returns the submission or every problem found.
 * Unknown fields are refused, so a submission means exactly what it says.
 */
export function parseSubmission(
  raw: unknown,
): { ok: true; value: Submission } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isObject(raw) || !hasOnly(raw, ['wasmHash', 'source', 'build'])) {
    return {
      ok: false,
      errors: ['a submission is an object with only wasmHash, source and build'],
    };
  }
  if (typeof raw.wasmHash !== 'string' || !HEX64.test(raw.wasmHash)) {
    errors.push('wasmHash must be 64 lowercase hex characters');
  }
  const source = raw.source;
  if (isObject(source) && 'archiveUri' in source) {
    if (!hasOnly(source, ['archiveUri', 'sha256']))
      errors.push('source with archiveUri takes only sha256 besides it');
    if (typeof source.archiveUri !== 'string' || !/^https:\/\/[^\s]+$/.test(source.archiveUri)) {
      errors.push('source.archiveUri must be an https URL');
    }
    if (typeof source.sha256 !== 'string' || !HEX64.test(source.sha256)) {
      errors.push('source.sha256 must be 64 lowercase hex characters');
    }
  } else if (isObject(source) && 'repo' in source) {
    if (!hasOnly(source, ['repo', 'commit']))
      errors.push('source with repo takes only commit besides it');
    if (typeof source.repo !== 'string' || !GITHUB_REPO.test(source.repo)) {
      errors.push('source.repo must be github:<owner>/<repo>');
    }
    if (typeof source.commit !== 'string' || !COMMIT.test(source.commit)) {
      errors.push('source.commit must be a full 40-character lowercase commit hash');
    }
  } else {
    errors.push('source must be { archiveUri, sha256 } or { repo, commit }');
  }
  const build = raw.build;
  if (!isObject(build) || !hasOnly(build, ['image', 'bldarg', 'bldopt', 'meta'])) {
    errors.push('build must be an object with image, bldopt, and optionally bldarg and meta');
  } else {
    if (typeof build.image !== 'string' || !isPlainArg(build.image))
      errors.push('build.image must be an image reference');
    if (!isStringArray(build.bldopt) || !build.bldopt.every((o) => LONG_FLAG.test(o))) {
      errors.push('build.bldopt must be a list of long flags such as --optimize');
    }
    if (
      build.bldarg !== undefined &&
      (!isStringArray(build.bldarg) || !build.bldarg.every(isPlainArg))
    ) {
      errors.push('build.bldarg must be a list of arguments without control characters');
    }
    if (
      build.meta !== undefined &&
      !(
        Array.isArray(build.meta) &&
        build.meta.every(
          (e) =>
            Array.isArray(e) &&
            e.length === 2 &&
            typeof e[0] === 'string' &&
            META_KEY.test(e[0]) &&
            typeof e[1] === 'string' &&
            isPlainArg(e[1]),
        )
      )
    ) {
      errors.push('build.meta must be a list of [key, value] pairs');
    }
  }
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, value: raw as unknown as Submission };
}

/** The codeload URL for a repo at a commit. */
export function codeloadUrl(repo: string, commit: string): string {
  const m = GITHUB_REPO.exec(repo);
  if (!m) throw new Error(`not a github: repo: ${repo}`);
  return `https://codeload.github.com/${m[1]}/${m[2]}/tar.gz/${commit}`;
}

/**
 * A warning when the image's tag does not name the stellar-cli version in
 * the wasm's `cliver` (for example `23.0.0#a1b2c3`).
 */
export function cliverWarning(image: string, cliver: string | undefined): string | undefined {
  if (!cliver) return undefined;
  const version = cliver.split('#')[0]?.trim();
  // name[:tag][@digest]; a ':' before the last '/' is a registry port.
  const name = image.split('@')[0] ?? '';
  const lastSegment = name.slice(name.lastIndexOf('/') + 1);
  const tag = lastSegment.includes(':')
    ? lastSegment.slice(lastSegment.indexOf(':') + 1)
    : undefined;
  if (!tag)
    return `the wasm was built by stellar-cli ${version}; the image has no tag, so its version is unknown`;
  if (tag.replace(/^v/, '') !== version) {
    return `the wasm was built by stellar-cli ${version}, the image is tagged ${tag}; the rebuilt meta may differ`;
  }
  return undefined;
}

async function defaultDownload(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`GET ${url}: ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

function untar(archive: string, dir: string, strip: number): Promise<void> {
  return new Promise((resolve, reject) => {
    // GNU tar refuses members with `..` and strips leading `/` by default.
    const child = spawn(
      'tar',
      ['-xzf', archive, '-C', dir, `--strip-components=${strip}`, '--no-same-owner'],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`tar exited ${code}: ${stderr.slice(-1024)}`)),
    );
  });
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Rebuilds a submitted source with a submitted plan and compares the result
 * with the deployed wasm.
 */
export async function verifyOutOfBand(
  wasm: Uint8Array,
  submission: Submission,
  config: OutOfBandConfig,
  wasmMeta: ReadonlyArray<readonly [string, string]> = [],
): Promise<OutOfBandOutcome> {
  const evidence: OutOfBandEvidence = { warnings: [] };
  const deployedHash = sha256(wasm);
  if (deployedHash !== submission.wasmHash) {
    return {
      tier: 'OutOfBand',
      verdict: 'Error',
      message: `the submission is for ${submission.wasmHash}, the wasm given hashes to ${deployedHash}`,
      evidence,
    };
  }
  if (!(await config.imageAllowed(submission.build))) {
    return {
      tier: 'OutOfBand',
      verdict: 'Unreproducible',
      slug: OUT_OF_BAND_SLUGS.imageNotAllowed,
      evidence,
    };
  }
  const cliver = wasmMeta.find(([k]) => k === 'cliver')?.[1];
  const warning = cliverWarning(submission.build.image, cliver);
  if (warning) evidence.warnings.push(warning);

  const { source } = submission;
  const fromRepo = 'repo' in source;
  const url = fromRepo ? codeloadUrl(source.repo, source.commit) : source.archiveUri;
  evidence.sourceUri = url;

  let bytes: Uint8Array;
  try {
    bytes = await (config.download ?? defaultDownload)(url);
  } catch (err) {
    return {
      tier: 'OutOfBand',
      verdict: 'Unreproducible',
      slug: OUT_OF_BAND_SLUGS.sourceUnavailable,
      evidence: { ...evidence, stderrTail: err instanceof Error ? err.message : String(err) },
    };
  }
  if (bytes.length > (config.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES)) {
    return {
      tier: 'OutOfBand',
      verdict: 'Unreproducible',
      slug: OUT_OF_BAND_SLUGS.sourceUnavailable,
      evidence: {
        ...evidence,
        stderrTail: `the source archive is ${bytes.length} bytes, over the limit`,
      },
    };
  }
  evidence.sourceSha256 = sha256(bytes);
  if (!fromRepo && evidence.sourceSha256 !== source.sha256) {
    return {
      tier: 'OutOfBand',
      verdict: 'Mismatch',
      slug: OUT_OF_BAND_SLUGS.submittedSourceHashDiffers,
      evidence,
    };
  }

  const meta: RebuildMeta = {
    sep58: {
      bldimg: submission.build.image,
      bldopt: submission.build.bldopt,
      bldarg: submission.build.bldarg ?? [],
      sourceSha256: evidence.sourceSha256,
      sourceUri: url,
    },
    entries: submission.build.meta ?? [],
  };
  const {
    imageAllowed: _allowed,
    download: _download,
    maxArchiveBytes: _max,
    ...rebuildConfig
  } = config;
  const outcome = await rebuildSep58(wasm, meta, {
    ...rebuildConfig,
    // Already validated by `config.imageAllowed(submission.build)` above.
    imageAllowed: () => true,
    // Only what the submission lists goes back through --meta.
    passbackKeys: new Set((submission.build.meta ?? []).map(([k]) => k)),
    fetchSource: async () => {
      const dir = await mkdtemp(join(tmpdir(), 'signet-oob-'));
      const cleanup = () => rm(dir, { recursive: true, force: true });
      try {
        const archive = join(dir, 'source.tar.gz');
        const tree = join(dir, 'source');
        await writeFile(archive, bytes);
        await mkdir(tree);
        await untar(archive, tree, fromRepo ? 1 : 0);
        return { dir: tree, cleanup };
      } catch (err) {
        await cleanup();
        throw err;
      }
    },
  });
  const merged = { ...outcome.evidence, ...evidence };
  switch (outcome.verdict) {
    case 'Verified':
      return { tier: 'OutOfBand', verdict: 'Verified', evidence: merged };
    case 'Mismatch':
      return {
        tier: 'OutOfBand',
        verdict: 'Mismatch',
        slug: OUT_OF_BAND_SLUGS.submittedRebuildDiffers,
        evidence: merged,
      };
    case 'Unreproducible':
      return { tier: 'OutOfBand', verdict: 'Unreproducible', slug: outcome.slug, evidence: merged };
    default:
      return { tier: 'OutOfBand', verdict: 'Error', message: outcome.message, evidence: merged };
  }
}
