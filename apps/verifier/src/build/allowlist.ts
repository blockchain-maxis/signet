/**
 * Build-plan allowlist check for SEP-58 rebuilds (#1151).
 *
 * Enforces SEP-58's Security Concerns before any container rebuild runs:
 * - `bldimg` must match #1141's `BLDIMG_RE`, start with an allowlisted
 *   repository prefix (`VERIFIER_IMAGE_ALLOWLIST`), and point to a single-arch
 *   manifest (not a multi-arch manifest list / OCI image index).
 * - `bldarg` must be absent or exactly `["contract", "build"]`.
 * - `bldopt` is restricted to a vetted subset of build flags; flags that write
 *   outside `/source`, inject `--meta`, or reach the network are refused.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BLDIMG_RE } from '../meta.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_IMAGE_ALLOWLIST = ['docker.io/stellar/stellar-cli'] as const;

/** SEP-58 build image regex from #1141 (`<registry>/<repo>@sha256:<64 hex>`). */
export const BLDIMG_DIGEST_RE = BLDIMG_RE;

export const MANIFEST_LIST_MEDIA_TYPES = new Set([
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.index.v1+json',
]);

const ALLOWED_BOOL_FLAGS = new Set([
  '--no-default-features',
  '--all-features',
  '--locked',
  '--optimize',
]);

const ALLOWED_VALUE_PREFIXES = [
  '--manifest-path=',
  '--package=',
  '--features=',
  '--profile=',
] as const;

export interface BuildPlanMeta {
  bldimg: string;
  bldarg?: readonly string[];
  bldopt?: readonly string[];
}

export interface AllowlistConfig {
  imageAllowlist?: readonly string[];
}

export interface AllowlistDeps {
  inspectMediaType?: (image: string) => Promise<string | null>;
  engine?: string;
  env?: NodeJS.ProcessEnv;
}

export type BuildPlanCheckResult =
  | {
      ok: true;
      warnings: string[];
    }
  | {
      ok: false;
      verdict: 'Unreproducible';
      reasonSlug: 'build_image_not_allowed' | 'build_arguments_not_allowed';
      message: string;
    };

export function parseImageAllowlist(raw = process.env.VERIFIER_IMAGE_ALLOWLIST): string[] {
  if (!raw || !raw.trim()) return [...DEFAULT_IMAGE_ALLOWLIST];
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : [...DEFAULT_IMAGE_ALLOWLIST];
}

async function defaultInspectMediaType(
  image: string,
  engine = 'docker',
  env?: NodeJS.ProcessEnv,
): Promise<string | null> {
  const { stdout } = await execFileAsync(
    engine,
    ['buildx', 'imagetools', 'inspect', '--raw', image],
    { encoding: 'utf8', ...(env ? { env } : {}) },
  );
  const parsed = JSON.parse(stdout) as { mediaType?: unknown };
  return typeof parsed.mediaType === 'string' ? parsed.mediaType : null;
}

function isSafeManifestPath(value: string): boolean {
  if (!value || value.startsWith('/') || value.startsWith('\\')) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  const normalized = value.replace(/\\/g, '/');
  if (normalized.split('/').some((seg) => seg === '..')) return false;
  return normalized === 'Cargo.toml' || normalized.endsWith('/Cargo.toml');
}

/**
 * Validates the build plan purely in memory (no container engine calls):
 * `bldimg` syntax and allowlist prefix, `bldarg`, and `bldopt`.
 */
export function checkStaticBuildPlan(
  meta: BuildPlanMeta,
  config: AllowlistConfig = {},
): BuildPlanCheckResult {
  const allowlist =
    config.imageAllowlist && config.imageAllowlist.length > 0
      ? config.imageAllowlist
      : parseImageAllowlist();

  // 1. Validate build image: digest-pinned with registry host and matching an allowed repo prefix.
  if (!BLDIMG_RE.test(meta.bldimg)) {
    return {
      ok: false,
      verdict: 'Unreproducible',
      reasonSlug: 'build_image_not_allowed',
      message: `Build image must match SEP-58 digest-pinned format: ${meta.bldimg}`,
    };
  }
  const repo = meta.bldimg.slice(0, meta.bldimg.indexOf('@'));
  const allowed = allowlist.some((prefix) => repo === prefix || repo.startsWith(`${prefix}/`));
  if (!allowed) {
    return {
      ok: false,
      verdict: 'Unreproducible',
      reasonSlug: 'build_image_not_allowed',
      message: `Build image repository is not allowlisted: ${repo}`,
    };
  }

  // 2. Validate bldarg: absent or exactly ["contract", "build"].
  if (meta.bldarg !== undefined && meta.bldarg.length > 0) {
    if (meta.bldarg.length !== 2 || meta.bldarg[0] !== 'contract' || meta.bldarg[1] !== 'build') {
      return {
        ok: false,
        verdict: 'Unreproducible',
        reasonSlug: 'build_arguments_not_allowed',
        message: `bldarg must be absent or ["contract", "build"], got ${JSON.stringify(meta.bldarg)}`,
      };
    }
  }

  // 3. Validate bldopt allowlist.
  const warnings: string[] = [];
  let hasLocked = false;
  for (const opt of meta.bldopt ?? []) {
    if (ALLOWED_BOOL_FLAGS.has(opt)) {
      if (opt === '--locked') hasLocked = true;
      continue;
    }
    const matchedPrefix = ALLOWED_VALUE_PREFIXES.find((p) => opt.startsWith(p));
    if (!matchedPrefix) {
      return {
        ok: false,
        verdict: 'Unreproducible',
        reasonSlug: 'build_arguments_not_allowed',
        message: `Build option is not allowed: ${opt}`,
      };
    }
    const value = opt.slice(matchedPrefix.length);
    if (!value || /\s/.test(value)) {
      return {
        ok: false,
        verdict: 'Unreproducible',
        reasonSlug: 'build_arguments_not_allowed',
        message: `Invalid value for ${matchedPrefix}: ${value}`,
      };
    }
    if (matchedPrefix === '--manifest-path=' && !isSafeManifestPath(value)) {
      return {
        ok: false,
        verdict: 'Unreproducible',
        reasonSlug: 'build_arguments_not_allowed',
        message: `Unsafe --manifest-path value: ${value}`,
      };
    }
  }

  if (!hasLocked) {
    warnings.push(
      'Build options omit --locked; SEP-58 §1 notes such builds are unlikely to be reproducible.',
    );
  }

  return { ok: true, warnings };
}

/**
 * Inspects the remote manifest media type and rejects multi-arch manifest
 * lists / OCI image indexes (SEP-58 §1 requires a single-arch manifest).
 */
export async function checkImageManifest(
  bldimg: string,
  deps: AllowlistDeps = {},
): Promise<BuildPlanCheckResult> {
  const inspect =
    deps.inspectMediaType ?? ((img: string) => defaultInspectMediaType(img, deps.engine, deps.env));
  const mediaType = await inspect(bldimg);
  if (mediaType && MANIFEST_LIST_MEDIA_TYPES.has(mediaType)) {
    return {
      ok: false,
      verdict: 'Unreproducible',
      reasonSlug: 'build_image_not_allowed',
      message: `Build image digest points to a multi-arch manifest list (${mediaType}), not a single-architecture manifest`,
    };
  }
  return { ok: true, warnings: [] };
}

export async function checkBuildPlan(
  meta: BuildPlanMeta,
  config: AllowlistConfig = {},
  deps: AllowlistDeps = {},
): Promise<BuildPlanCheckResult> {
  const staticCheck = checkStaticBuildPlan(meta, config);
  if (!staticCheck.ok) return staticCheck;

  const manifestCheck = await checkImageManifest(meta.bldimg, deps);
  if (!manifestCheck.ok) return manifestCheck;

  return { ok: true, warnings: staticCheck.warnings };
}
