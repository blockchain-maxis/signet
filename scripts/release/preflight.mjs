#!/usr/bin/env node
/**
 * CLI release preflight check (#1228).
 *
 * Usage:
 *   node scripts/release/preflight.mjs cli-vX.Y.Z
 *
 * Checks (read-only — never writes git tags or commits):
 *   1. Tag matches `cli-v<semver>`.
 *   2. Tag does not already exist on `origin` (`git ls-remote --tags origin`).
 *   3. Version is newer than the latest `@signet/cli` on npm (404 = never published = ok).
 *   4. `CHANGELOG.md` has a section header for this version.
 *   5. Every `cli/npm/*\/package.json` is still at version `0.0.0`.
 */

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TAG_RE = /^cli-v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export function parseSemver(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? null,
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  }
  if (pa.prerelease === pb.prerelease) return 0;
  if (pa.prerelease === null) return 1;
  if (pb.prerelease === null) return -1;
  return pa.prerelease.localeCompare(pb.prerelease);
}

export async function runPreflight(tag, deps = {}) {
  const root = deps.root ?? process.cwd();
  const lsRemote =
    deps.lsRemote ??
    ((refTag) =>
      execFileSync('git', ['ls-remote', '--tags', 'origin', `refs/tags/${refTag}`], {
        cwd: root,
        encoding: 'utf8',
      }));
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const readFileFn = deps.readFile ?? ((p) => readFileSync(p, 'utf8'));
  const listNpmPackages =
    deps.listNpmPackages ??
    (() => {
      const npmDir = resolve(root, 'cli/npm');
      return readdirSync(npmDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => resolve(npmDir, d.name, 'package.json'));
    });

  // 1. Tag format
  if (!tag || !TAG_RE.test(tag)) {
    return {
      ok: false,
      error: `Invalid tag "${tag ?? ''}". Expected format: cli-v<major>.<minor>.<patch> (optional prerelease).`,
    };
  }
  const version = tag.slice('cli-v'.length);

  // 2. Tag not already on origin
  const remoteOut = lsRemote(tag).trim();
  if (remoteOut.length > 0) {
    return { ok: false, error: `Tag "${tag}" already exists on origin.` };
  }

  // 3. Version greater than latest on npm (404 = never published = ok)
  const npmUrl = 'https://registry.npmjs.org/@signet%2Fcli/latest';
  const res = await fetchFn(npmUrl);
  if (res.status !== 404) {
    if (!res.ok) {
      return {
        ok: false,
        error: `Failed to query npm registry (${res.status}).`,
      };
    }
    const body = await res.json();
    const published = body?.version;
    if (typeof published === 'string' && compareSemver(version, published) <= 0) {
      return {
        ok: false,
        error: `Version ${version} must be greater than the latest published @signet/cli (${published}).`,
      };
    }
  }

  // 4. CHANGELOG.md has a section for this version
  const changelog = readFileFn(resolve(root, 'CHANGELOG.md'));
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sectionRe = new RegExp(`^##\\s+\\[?(?:cli-v|v)?${escaped}\\]?(?:\\s|$|-)`, 'm');
  if (!sectionRe.test(changelog)) {
    return {
      ok: false,
      error: `CHANGELOG.md has no section for version ${version}.`,
    };
  }

  // 5. Every cli/npm/*/package.json is still at 0.0.0
  for (const pkgPath of listNpmPackages()) {
    const pkg = JSON.parse(readFileFn(pkgPath));
    if (pkg.version !== '0.0.0') {
      return {
        ok: false,
        error: `${pkgPath} is at version "${pkg.version}" instead of "0.0.0" (a staged tree may have been committed).`,
      };
    }
  }

  return {
    ok: true,
    version,
    commands: [`git tag -a ${tag} -m "${tag}"`, `git push origin ${tag}`],
  };
}

const isMain =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const tag = process.argv[2];
  const result = await runPreflight(tag);
  if (!result.ok) {
    console.error(`preflight failed: ${result.error}`);
    process.exit(1);
  }
  console.log(`preflight ok for ${tag} (version ${result.version}). Next steps:`);
  for (const cmd of result.commands) {
    console.log(`  ${cmd}`);
  }
}
