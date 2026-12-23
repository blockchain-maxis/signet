/**
 * Build-plan allowlist check for SEP-58 rebuilds (#1151).
 *
 * DRAFT NOTE: Hook integration with #1150's container runner and #1141's
 * SEP-58 metadata parser will be wired once those PRs merge.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_IMAGE_ALLOWLIST = ['docker.io/stellar/stellar-cli'] as const;

/** SEP-58 build image pinned by SHA-256 digest (`<repo>@sha256:<64 hex>`). */
export const BLDIMG_DIGEST_RE =
  /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*@sha256:[0-9a-f]{64}$/;

const MANIFEST_LIST_MEDIA_TYPES = new Set([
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

async function defaultInspectMediaType(image: string): Promise<string | null> {
  const { stdout } = await execFileAsync('docker', [
    'buildx',
    'imagetools',
    'inspect',
    '--raw',
    image,
  ]);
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

export async function checkBuildPlan(
  meta: BuildPlanMeta,
  config: AllowlistConfig = {},
  deps: AllowlistDeps = {},
): Promise<BuildPlanCheckResult> {
  const allowlist =
    config.imageAllowlist && config.imageAllowlist.length > 0
      ? config.imageAllowlist
      : parseImageAllowlist();

  // 1. Validate build image: digest-pinned and matching an allowed repo prefix.
  if (!BLDIMG_DIGEST_RE.test(meta.bldimg)) {
    return {
      ok: false,
      verdict: 'Unreproducible',
      reasonSlug: 'build_image_not_allowed',
      message: `Build image must be pinned by sha256 digest: ${meta.bldimg}`,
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

  // 2. Reject multi-arch manifest lists (SEP-58 §1 requires single-arch manifest).
  const inspect = deps.inspectMediaType ?? defaultInspectMediaType;
  const mediaType = await inspect(meta.bldimg);
  if (mediaType && MANIFEST_LIST_MEDIA_TYPES.has(mediaType)) {
    return {
      ok: false,
      verdict: 'Unreproducible',
      reasonSlug: 'build_image_not_allowed',
      message: `Build image digest points to a multi-arch manifest list (${mediaType}), not a single-architecture manifest`,
    };
  }

  // 3. Validate bldarg: absent or exactly ["contract", "build"].
  if (meta.bldarg !== undefined && meta.bldarg.length > 0) {
    if (
      meta.bldarg.length !== 2 ||
      meta.bldarg[0] !== 'contract' ||
      meta.bldarg[1] !== 'build'
    ) {
      return {
        ok: false,
        verdict: 'Unreproducible',
        reasonSlug: 'build_arguments_not_allowed',
        message: `bldarg must be absent or ["contract", "build"], got ${JSON.stringify(meta.bldarg)}`,
      };
    }
  }

  // 4. Validate bldopt allowlist.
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
    warnings.push('Build options omit --locked; SEP-58 §1 notes such builds are unlikely to be reproducible.');
  }

  return { ok: true, warnings };
}
