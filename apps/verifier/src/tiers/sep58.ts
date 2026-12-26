/**
 * @file apps/verifier/src/tiers/sep58.ts
 *
 * The strict tier (#1150): rebuild a wasm from its SEP-58 metadata with no
 * trust in the producer's CI, and compare sha256. SEP-58 Appendix A gives the
 * procedure, and `stellar contract verify` was never merged
 * (stellar/stellar-cli#2586), so the worker does it itself:
 *
 *   1. Missing `bldimg` and `source_sha256` is `Unreproducible`, "no SEP-58
 *      meta"; only one of them is "meta incomplete".
 *   2. The source comes from the `fetchSource` hook (`archiveSource`, #1149),
 *      which checks it against `source_sha256` and unpacks it.
 *   3. The toolchain is the image's own: `<engine> run --rm --entrypoint
 *      rustup <bldimg> default`, first field.
 *   4. The build is one argv array, never a shell string:
 *
 *        <engine> run --rm --name <unique> [sandbox flags] -v <src>:/source
 *          -e RUSTUP_TOOLCHAIN=<tc> <bldimg> <bldarg… or contract build>
 *          <bldopt…> --meta k=v …
 *
 *   5. Each `.wasm` under `target/<triple>/release/` is a candidate; any match
 *      with the on-chain hash is `Verified`, none is `Mismatch` with both
 *      hashes.
 *
 * Which entries go back through `--meta`: the SEP-58 and SEP-55 keys in
 * `META_PASSBACK_KEYS`, `bldopt` included, in the order they appear on the
 * wasm, so the rebuilt `contractmetav0` section can come out byte-identical.
 * Checked against stellar-cli main (cmd/soroban-cli/src/commands/contract/
 * build.rs at 0c905da, `encoded_new_meta`): `contract build` writes only
 * `cliver` itself, then each `--meta` in order. It does not add a `bldopt`
 * per flag, as Appendix A says it does, so a recorded `bldopt` came from
 * `--meta` and has to be passed back. Never passed back: `cliver` (the CLI's),
 * `rsver` and `rssdkver` (soroban-sdk's, from the source), and any key outside
 * the SEP-58/SEP-55 set, which comes from the source's own `contractmeta!`.
 * The repo pins no build image yet (#1151), so this is checked against the
 * CLI source, not a pinned image; #1157's real rebuild is the end-to-end
 * check. If a future stellar-cli starts writing `bldopt` itself, drop it from
 * the set.
 *
 * Isolation. Baseline applied here: `--rm`, a unique `--name`, no host
 * environment passed into the container beyond `RUSTUP_TOOLCHAIN`, and the
 * engine socket is never mounted. The image allowlist (#1151) and the sandbox
 * flags (#1154) plug in through `imageAllowed` and `sandboxFlags`.
 * Untrusted wasms must not be rebuilt in production before #1154 merges:
 * without it, the build runs whatever the source's build script does, with
 * network access.
 *
 * Engine. `VERIFIER_CONTAINER_ENGINE` (default `docker`). Every command used
 * (`info`, `pull`, `run --rm --name --entrypoint -v -e`, `kill`) exists with
 * the same flags in podman's docker-compatible CLI; that is from its docs and
 * has not been run against podman here. A missing
 * engine or a daemon that is down is a verifier `Error`, never a verdict about
 * the contract.
 */

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  checkImageManifest,
  checkStaticBuildPlan,
  type AllowlistConfig,
  type AllowlistDeps,
  type BuildPlanCheckResult,
} from '../build/allowlist.js';
import { SOURCE_SLUGS, SourceError } from '../source/archive.js';

/** SEP-58 meta as #1141's reader returns it. */
export interface Sep58Meta {
  bldimg?: string;
  bldopt: string[];
  bldarg: string[];
  sourceSha256?: string;
  sourceUri?: string;
}

/** The parts of #1141's `BuildMeta` the rebuild reads. */
export interface RebuildMeta {
  sep58: Sep58Meta;
  /** Every SEP-46 meta entry, in on-wasm order. */
  entries: ReadonlyArray<readonly [string, string]>;
}

/** Meta keys passed back through `--meta`. See the module doc. */
export const META_PASSBACK_KEYS: ReadonlySet<string> = new Set([
  'bldimg',
  'bldarg',
  'bldopt',
  'source_sha256',
  'source_uri',
  'source_repo',
  'home_domain',
]);

/**
 * Reason slugs. #1142 maps them to the Q-07 reason codes and an on-chain
 * `Attestation`; until it lands they are this tier's own.
 */
export const SEP58_SLUGS = {
  noMeta: 'no_sep58_meta',
  metaIncomplete: 'sep58_meta_incomplete',
  imageNotAllowed: 'build_image_not_allowed',
  argumentsNotAllowed: 'build_arguments_not_allowed',
  imageUnavailable: 'build_image_unavailable',
  sourceUnavailable: SOURCE_SLUGS.unavailable,
  sourceHashDiffers: SOURCE_SLUGS.hashDiffers,
  archiveUnsafeOrUnsupported: SOURCE_SLUGS.unsafeOrUnsupported,
  buildFailed: 'build_failed',
  buildTimedOut: 'build_timed_out',
  rebuiltHashDiffers: 'rebuilt_hash_differs',
} as const;

export type Sep58Slug = (typeof SEP58_SLUGS)[keyof typeof SEP58_SLUGS];

export interface Sep58Evidence {
  expectedHash: string;
  image?: string;
  toolchain?: string;
  argv?: string[];
  /** sha256 of every candidate output, by path relative to the source. */
  rebuilt?: Record<string, string>;
  /** The output that matched, when one did. */
  matched?: string;
  /** Meta entries that differ between the deployed and rebuilt wasm, when a reader is configured. */
  metaDiff?: { key: string; deployed: string | null; rebuilt: string | null }[];
  /** Non-fatal plan warnings (e.g. missing `--locked`). */
  warnings?: string[];
  /** The last 4 KiB of the build's stderr. */
  stderrTail?: string;
}

export type Sep58Outcome =
  | { verdict: 'Verified'; evidence: Sep58Evidence }
  | { verdict: 'Mismatch'; slug: Sep58Slug; evidence: Sep58Evidence }
  | { verdict: 'Unreproducible'; slug: Sep58Slug; evidence: Sep58Evidence }
  | { verdict: 'Error'; message: string; evidence: Sep58Evidence };

export interface FetchedSource {
  /** Absolute path of the unpacked source, mounted at /source. */
  dir: string;
  cleanup?: () => Promise<void>;
}

export interface RebuildConfig {
  /** Container engine binary. Defaults to `VERIFIER_CONTAINER_ENGINE` or `docker`. */
  engine?: string;
  /** Per-build timeout. Defaults to `VERIFIER_REBUILD_TIMEOUT_MS` or 15 minutes. */
  rebuildTimeoutMs?: number;
  /** Image pull timeout. Defaults to `VERIFIER_PULL_TIMEOUT_MS` or 10 minutes. */
  pullTimeoutMs?: number;
  /** #1149: fetch the source `meta` names, verify it, and unpack it. */
  fetchSource: (meta: Sep58Meta) => Promise<FetchedSource>;
  /**
   * #1151 hook: optional override for build-plan validation. When omitted,
   * `rebuildSep58` enforces `checkStaticBuildPlan` before any engine call and
   * `checkImageManifest` before pulling or running the image.
   */
  imageAllowed?: (meta: Sep58Meta) => boolean | BuildPlanCheckResult | Promise<boolean | BuildPlanCheckResult>;
  /** #1151 allowlist configuration and manifest-inspection override. */
  allowlist?: AllowlistConfig & Pick<AllowlistDeps, 'inspectMediaType'>;
  /** #1154 hook: extra `run` flags that sandbox the build. */
  sandboxFlags?: () => string[];
  /** #1141's reader, to diff the rebuilt wasm's meta on a mismatch. */
  readMeta?: (wasm: Uint8Array) => RebuildMeta;
  /** Keys passed back through `--meta`. Defaults to `META_PASSBACK_KEYS`; the out-of-band tier (#1153) passes only what a submission lists. */
  passbackKeys?: ReadonlySet<string>;
  /** Environment the engine process gets. Defaults to `process.env`; only engine-related variables are kept. */
  env?: NodeJS.ProcessEnv;
}

const STDERR_TAIL_BYTES = 4096;
const DEFAULT_REBUILD_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_PULL_TIMEOUT_MS = 10 * 60 * 1000;

/** Variables the engine CLI itself may need. None reach the container. */
const ENGINE_ENV = [
  'PATH',
  'HOME',
  'DOCKER_HOST',
  'DOCKER_CONFIG',
  'CONTAINER_HOST',
  'XDG_RUNTIME_DIR',
  'TMPDIR',
];

function numberFromEnv(raw: string | undefined, fallback: number): number {
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** The `--meta k=v` arguments, in on-wasm order. Each value stays one argv element. */
export function metaArgs(
  entries: RebuildMeta['entries'],
  keys: ReadonlySet<string> = META_PASSBACK_KEYS,
): string[] {
  const args: string[] = [];
  for (const [key, value] of entries) {
    if (keys.has(key)) args.push('--meta', `${key}=${value}`);
  }
  return args;
}

/** The full build argv after the engine binary. */
export function buildArgv(opts: {
  name: string;
  sourceDir: string;
  toolchain: string;
  meta: RebuildMeta;
  sandboxFlags?: string[];
  passbackKeys?: ReadonlySet<string>;
}): string[] {
  const { sep58 } = opts.meta;
  return [
    'run',
    '--rm',
    '--name',
    opts.name,
    ...(opts.sandboxFlags ?? []),
    '-v',
    `${opts.sourceDir}:/source`,
    '-e',
    `RUSTUP_TOOLCHAIN=${opts.toolchain}`,
    sep58.bldimg as string,
    ...(sep58.bldarg.length > 0 ? sep58.bldarg : ['contract', 'build']),
    ...sep58.bldopt,
    ...metaArgs(opts.meta.entries, opts.passbackKeys),
  ];
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when the engine binary could not be started. */
  spawnError?: NodeJS.ErrnoException;
}

function run(
  engine: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  onTimeout?: () => Promise<void>,
): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(engine, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES * 4);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      void (onTimeout ? onTimeout() : Promise.resolve()).finally(() => child.kill('SIGKILL'));
    }, timeoutMs);
    child.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr, timedOut, spawnError: err });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

function tail(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  return bytes.length <= STDERR_TAIL_BYTES
    ? text
    : bytes.subarray(bytes.length - STDERR_TAIL_BYTES).toString('utf8');
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Every `.wasm` directly under `target/<triple>/release/`, relative to the source. */
async function candidateOutputs(sourceDir: string): Promise<string[]> {
  const target = join(sourceDir, 'target');
  const found: string[] = [];
  let triples: string[];
  try {
    triples = await readdir(target);
  } catch {
    return found;
  }
  for (const triple of triples.sort()) {
    let files: string[];
    try {
      files = await readdir(join(target, triple, 'release'));
    } catch {
      continue;
    }
    for (const file of files.sort()) {
      if (file.endsWith('.wasm')) found.push(join('target', triple, 'release', file));
    }
  }
  return found;
}

function diffMeta(
  deployed: RebuildMeta['entries'],
  rebuilt: RebuildMeta['entries'],
): Sep58Evidence['metaDiff'] {
  const toMap = (entries: RebuildMeta['entries']) => {
    const map = new Map<string, string>();
    for (const [k, v] of entries) map.set(k, map.has(k) ? `${map.get(k)}\n${v}` : v);
    return map;
  };
  const a = toMap(deployed);
  const b = toMap(rebuilt);
  const keys = [...new Set([...a.keys(), ...b.keys()])].sort();
  return keys
    .filter((key) => a.get(key) !== b.get(key))
    .map((key) => ({ key, deployed: a.get(key) ?? null, rebuilt: b.get(key) ?? null }));
}

/**
 * Rebuilds the deployed `wasm` from its SEP-58 meta (#1141's reading of the
 * same bytes) and compares sha256. The wasm's sha256 is its on-chain hash.
 */
export async function rebuildSep58(
  wasm: Uint8Array,
  meta: RebuildMeta,
  config: RebuildConfig,
): Promise<Sep58Outcome> {
  const sourceEnv = config.env ?? process.env;
  const engine = config.engine ?? sourceEnv.VERIFIER_CONTAINER_ENGINE ?? 'docker';
  const rebuildTimeoutMs =
    config.rebuildTimeoutMs ??
    numberFromEnv(sourceEnv.VERIFIER_REBUILD_TIMEOUT_MS, DEFAULT_REBUILD_TIMEOUT_MS);
  const pullTimeoutMs =
    config.pullTimeoutMs ??
    numberFromEnv(sourceEnv.VERIFIER_PULL_TIMEOUT_MS, DEFAULT_PULL_TIMEOUT_MS);
  const env: NodeJS.ProcessEnv = {};
  for (const key of ENGINE_ENV) if (sourceEnv[key] !== undefined) env[key] = sourceEnv[key];

  const { sep58 } = meta;
  const evidence: Sep58Evidence = { expectedHash: sha256(wasm) };
  if (!sep58.bldimg && !sep58.sourceSha256) {
    return { verdict: 'Unreproducible', slug: SEP58_SLUGS.noMeta, evidence };
  }
  if (!sep58.bldimg || !sep58.sourceSha256) {
    return { verdict: 'Unreproducible', slug: SEP58_SLUGS.metaIncomplete, evidence };
  }
  evidence.image = sep58.bldimg;
  if (config.imageAllowed) {
    const allowed = await config.imageAllowed(sep58);
    if (allowed === false) {
      return { verdict: 'Unreproducible', slug: SEP58_SLUGS.imageNotAllowed, evidence };
    }
    if (typeof allowed === 'object') {
      if (!allowed.ok) {
        return {
          verdict: 'Unreproducible',
          slug: allowed.reasonSlug,
          evidence: { ...evidence, stderrTail: tail(allowed.message) },
        };
      }
      if (allowed.warnings.length > 0) {
        evidence.warnings = [...allowed.warnings];
      }
    }
  } else {
    const staticCheck = checkStaticBuildPlan(
      { bldimg: sep58.bldimg, bldarg: sep58.bldarg, bldopt: sep58.bldopt },
      config.allowlist,
    );
    if (!staticCheck.ok) {
      return {
        verdict: 'Unreproducible',
        slug: staticCheck.reasonSlug,
        evidence: { ...evidence, stderrTail: tail(staticCheck.message) },
      };
    }
    if (staticCheck.warnings.length > 0) {
      evidence.warnings = [...staticCheck.warnings];
    }
  }

  const info = await run(engine, ['info'], env, 30_000);
  if (info.spawnError || info.code !== 0) {
    const why =
      info.spawnError?.code === 'ENOENT'
        ? `${engine} is not installed`
        : `${engine} is not running`;
    return { verdict: 'Error', message: `container engine unavailable: ${why}`, evidence };
  }

  if (!config.imageAllowed) {
    let manifestCheck: BuildPlanCheckResult;
    try {
      manifestCheck = await checkImageManifest(sep58.bldimg, {
        engine,
        env,
        inspectMediaType: config.allowlist?.inspectMediaType,
      });
    } catch (err) {
      return {
        verdict: 'Unreproducible',
        slug: SEP58_SLUGS.imageUnavailable,
        evidence: {
          ...evidence,
          stderrTail: tail(err instanceof Error ? err.message : String(err)),
        },
      };
    }
    if (!manifestCheck.ok) {
      return {
        verdict: 'Unreproducible',
        slug: manifestCheck.reasonSlug,
        evidence: { ...evidence, stderrTail: tail(manifestCheck.message) },
      };
    }
  }

  const pull = await run(engine, ['pull', sep58.bldimg], env, pullTimeoutMs);
  if (pull.code !== 0) {
    return {
      verdict: 'Unreproducible',
      slug: SEP58_SLUGS.imageUnavailable,
      evidence: {
        ...evidence,
        stderrTail: tail(pull.timedOut ? 'image pull timed out' : pull.stderr),
      },
    };
  }

  const toolchainRun = await run(
    engine,
    ['run', '--rm', '--entrypoint', 'rustup', sep58.bldimg, 'default'],
    env,
    pullTimeoutMs,
  );
  const toolchain =
    toolchainRun.code === 0 ? toolchainRun.stdout.trim().split(/\s+/)[0] : undefined;
  if (!toolchain) {
    return {
      verdict: 'Unreproducible',
      slug: SEP58_SLUGS.buildFailed,
      evidence: {
        ...evidence,
        stderrTail: tail(`could not read the image's rustup default: ${toolchainRun.stderr}`),
      },
    };
  }
  evidence.toolchain = toolchain;

  let source: FetchedSource;
  try {
    source = await config.fetchSource(sep58);
  } catch (err) {
    return {
      verdict: 'Unreproducible',
      slug: err instanceof SourceError ? err.slug : SEP58_SLUGS.sourceUnavailable,
      evidence: { ...evidence, stderrTail: tail(err instanceof Error ? err.message : String(err)) },
    };
  }

  try {
    const name = `signet-rebuild-${randomBytes(8).toString('hex')}`;
    const argv = buildArgv({
      name,
      sourceDir: source.dir,
      toolchain,
      meta,
      sandboxFlags: config.sandboxFlags?.(),
      passbackKeys: config.passbackKeys,
    });
    evidence.argv = argv;
    const build = await run(engine, argv, env, rebuildTimeoutMs, async () => {
      await run(engine, ['kill', name], env, 30_000);
    });
    if (build.timedOut) {
      return {
        verdict: 'Unreproducible',
        slug: SEP58_SLUGS.buildTimedOut,
        evidence: { ...evidence, stderrTail: tail(build.stderr) },
      };
    }
    if (build.code !== 0) {
      return {
        verdict: 'Unreproducible',
        slug: SEP58_SLUGS.buildFailed,
        evidence: { ...evidence, stderrTail: tail(build.stderr) },
      };
    }

    const outputs = await candidateOutputs(source.dir);
    if (outputs.length === 0) {
      return {
        verdict: 'Unreproducible',
        slug: SEP58_SLUGS.buildFailed,
        evidence: {
          ...evidence,
          stderrTail: tail(`the build wrote no .wasm under target/*/release/\n${build.stderr}`),
        },
      };
    }
    const rebuilt: Record<string, string> = {};
    const bytesByPath = new Map<string, Uint8Array>();
    for (const path of outputs) {
      const bytes = await readFile(join(source.dir, path));
      bytesByPath.set(path, bytes);
      rebuilt[path] = sha256(bytes);
    }
    evidence.rebuilt = rebuilt;
    const matched = outputs.find((path) => rebuilt[path] === evidence.expectedHash);
    if (matched) {
      return { verdict: 'Verified', evidence: { ...evidence, matched } };
    }
    if (config.readMeta && outputs.length === 1) {
      const only = bytesByPath.get(outputs[0] as string) as Uint8Array;
      evidence.metaDiff = diffMeta(meta.entries, config.readMeta(only).entries);
    }
    return { verdict: 'Mismatch', slug: SEP58_SLUGS.rebuiltHashDiffers, evidence };
  } finally {
    await source.cleanup?.().catch(() => undefined);
  }
}
