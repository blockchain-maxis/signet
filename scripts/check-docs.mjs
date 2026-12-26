#!/usr/bin/env node
/**
 * Docs drift guard — fails CI when markdown goes stale.
 *
 * Checks:
 *   (a) broken relative links and dead anchors in tracked *.md
 *   (b) env vars referenced in docs missing from .env.example, and vice versa
 *   (c) pnpm / cargo invocations in code fences that don't exist in package.json
 *       or the Cargo workspace
 *   (d) routes: a public page missing from the README "Live site" table, a site
 *       path in a doc that no route serves, a v1 route not named in
 *       docs/API_V1.md
 *
 * Failures print file:line. Target runtime: well under 60s (no network).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// CHECK_DOCS_ROOT points the check at another tree; scripts/check-docs.test.mjs
// uses it to run against a temporary one.
const ROOT = process.env.CHECK_DOCS_ROOT
  ? path.resolve(process.env.CHECK_DOCS_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];

function err(file, line, message) {
  const loc = line ? `${rel(file)}:${line}` : rel(file);
  errors.push(`${loc}: ${message}`);
}

function rel(p) {
  return path.relative(ROOT, p).split(path.sep).join('/');
}

function walkMd(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    // `.claude` is gitignored agent scratch (worktree copies of the repo), not docs.
    if (['node_modules', '.git', 'target', '.claude'].includes(ent.name)) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkMd(p, out);
    else if (ent.name.endsWith('.md')) out.push(p);
  }
  return out;
}

/** GitHub-flavoured heading slug. */
function slugify(heading) {
  return heading
    .replace(/^#{1,6}\s+/, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
}

function collectAnchors(text) {
  const anchors = new Set();
  const counts = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!/^#{1,6}\s+\S/.test(line)) continue;
    let slug = slugify(line);
    const n = (counts.get(slug) ?? 0) + 1;
    counts.set(slug, n);
    if (n > 1) slug = `${slug}-${n - 1}`;
    anchors.add(slug);
  }
  return anchors;
}

// ── (a) links + anchors ─────────────────────────────────────────────

const mdFiles = walkMd(ROOT);

/**
 * The backlog (and the gitignored local MAINTAINER.md) propose env vars and
 * scripts that don't exist yet by design, so they are held to (a) links and
 * anchors only, not to (b) and (c).
 */
const PLANNING_DOCS = new Set(['ISSUES.md', 'MAINTAINER.md']);
const isPlanningDoc = (file) => PLANNING_DOCS.has(rel(file));
const anchorCache = new Map();

function anchorsFor(file) {
  if (!anchorCache.has(file)) {
    anchorCache.set(file, collectAnchors(fs.readFileSync(file, 'utf8')));
  }
  return anchorCache.get(file);
}

const LINK_RE = /\[([^\]]*)\]\(([^)]+)\)/g;

for (const file of mdFiles) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  lines.forEach((line, idx) => {
    // skip links inside inline/fenced code loosely: ignore lines that are pure fence
    if (/^\s*```/.test(line)) return;
    LINK_RE.lastIndex = 0;
    let m;
    while ((m = LINK_RE.exec(line))) {
      let href = m[2].trim();
      // strip optional title: url "title"
      const sp = href.match(/^<?([^\s>]+)>?(?:\s+["'].*)?$/);
      if (sp) href = sp[1];
      if (
        !href ||
        href.startsWith('http://') ||
        href.startsWith('https://') ||
        href.startsWith('mailto:')
      ) {
        continue;
      }

      const hashIdx = href.indexOf('#');
      const filePart = hashIdx === -1 ? href : href.slice(0, hashIdx);
      const anchor = hashIdx === -1 ? '' : href.slice(hashIdx + 1);

      let targetFile = file;
      if (filePart) {
        targetFile = path.normalize(path.join(path.dirname(file), decodeURIComponent(filePart)));
        if (!fs.existsSync(targetFile)) {
          err(file, idx + 1, `broken relative link → ${href}`);
          continue;
        }
      }

      if (anchor) {
        if (!targetFile.endsWith('.md')) continue; // non-md anchors not checked
        const anchors = anchorsFor(targetFile);
        if (!anchors.has(anchor.toLowerCase()) && !anchors.has(anchor)) {
          err(file, idx + 1, `dead anchor → ${href}`);
        }
      }
    }
  });
}

// ── (b) env vars ────────────────────────────────────────────────────

const ENV_EXAMPLE = path.join(ROOT, '.env.example');
const exampleText = fs.readFileSync(ENV_EXAMPLE, 'utf8');
const exampleVars = new Set();
for (const line of exampleText.split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z][A-Z0-9_]{2,})\s*=/);
  if (m) exampleVars.add(m[1]);
}

/** Standard / non-app env names that docs may mention without listing in .env.example. */
const ENV_ALLOW = new Set([
  'NODE_ENV',
  'PATH',
  'HOME',
  'CI',
  'GITHUB_ACTIONS',
  'DEPLOY_ENABLED', // GitHub repo variable, not app env
  'INDEXER_CRON_ENABLED', // GitHub repo variable, not app env — see indexer-tick.yml
  'MAINNET_RPC_URL', // GitHub repo variable, not app env — see sandbox-fidelity.yml
  'IDENTITY_REGISTRY_ID', // GitHub repo variable, not app env — see keepalive.yml
  'PRODUCTION_URL', // GitHub repo variable, not app env — see keepalive.yml and production-check.yml
  'BUDGET_BYTES', // CI workflow env
  'BUILD_ONLY', // shell env for scripts/release/build-cli.sh, not app env
  'SIMULATOR_DIR', // shell env for scripts/release/build-cli.sh, not app env
  'DEMO_HORIZON_URL', // GitHub repo variable, not app env
  'DEMO_WALLETS_REQUIRE_HORIZON', // GitHub repo variable, not app env
  'NETWORK', // shell override for deploy-contract.sh / deploy-attestation-registry.sh
  'STELLAR_ACCOUNT', // shell override for deploy-contract.sh / deploy-attestation-registry.sh
  'ATTESTATION_DEPLOYER_SECRET', // shell env for deploy-attestation-registry.sh, not app env
  'ADMIN_ADDRESS', // shell override for deploy-contract.sh
  'RPC_URL', // shell override for deploy-contract.sh / deploy-attestation-registry.sh (NETWORK_PASSPHRASE is listed below as a stellar.toml key)
  'SIGNET_URL', // shell env for the cli/ Go module, not the pnpm workspace's .env
  'STELLAR_SIGN_WITH_KEY', // shell env the stellar CLI already reads; cli/ honours it, not app env
  'SIGNET_DEPLOY_KEY', // CI secret holding the deploy key, exported as STELLAR_SIGN_WITH_KEY
  'WAYLAND_DISPLAY', // standard desktop-session env var, not app config
  'NO_COLOR', // https://no-color.org convention the CLI honours, not app config
  'CARGO_TARGET_DIR', // cargo's own build-directory variable, which signet dev leaves alone
  'CLI_RELEASE_ENABLED', // GitHub repo variable, not app env — see release-cli.yml
  'NPM_TOKEN', // GitHub Actions secret, not app env — see release-cli.yml
  'SIGNET_SIMULATOR_PATH', // docs/CLI_RUST_BRIDGE.md — future Go CLI env, not this web app's
  'SIGNET_NETWORK', // shell env for the cli/ Go module (network override), not the pnpm workspace's .env
  'SIGNET_CONTEXT', // shell env for the cli/ Go module (context override), not the pnpm workspace's .env
  'SIGNET_REGISTRY_WASM', // test input for the simulator's registry goldens (docs/SANDBOX.md), not app env
  'UPDATE_GOLDEN', // test flag that rewrites the simulator's goldens, not app env
  'INDEXER_TEST_DATABASE_URL', // throwaway database for the indexer integration suite (docs/INDEXER.md), not app env
  'VERIFIER_INTEGRATION', // turns on the verifier's container and GitHub tests (apps/verifier/README.md), not app env
  'VERIFIER_GITHUB_TOKEN', // GitHub token for the same tests, not app env
  'SIGNET_API_KEY', // examples/grant-portal's own env (an sgk_ key it sends), not this app's
]);

/**
 * Exported code identifiers that happen to be SCREAMING_SNAKE. Docs cite these
 * as symbols, not configuration, so requiring them in `.env.example` would be
 * wrong — and the alternative (not backticking a real identifier) is worse.
 * Add to this list rather than weakening the pattern below.
 */
const NOT_ENV_IDENTIFIERS = new Set([
  'RESERVED_HANDLES', // packages/types
  'HANDLE_MAX_LEN', // packages/types
  'HANDLE_PATTERN', // packages/types
  'FROZEN_CODES', // scripts/check-contract-errors.mjs append-only list
  'BASE_FEE', // @stellar/stellar-sdk constant
  'MAX_BATCH_SIZE', // identity-registry contract constant
  'MAX_HANDLE_LEN', // identity-registry contract constant
  'RECORD_TTL', // attestation-registry contract constant
  'INDEX_TTL', // attestation-registry contract constant
  'VERIFIER_TTL', // attestation-registry contract constant
  'INSTANCE_TTL', // attestation-registry contract constant
  'TTL_THRESHOLD', // attestation-registry contract constant
  'INVOKE_HOST_FUNCTION_ENTRY_ARCHIVED', // Stellar result code, not env
  'DB_OPERATIONS_PER_WALLET', // apps/web/lib/profiles.ts — bounded read, not config
  'HORIZON_MAX_RECORDS', // apps/web/lib/server/horizon.ts — bounded read, not config
  'MAX_WASM_BYTES', // packages/spec — parser limit, not config
  'MAX_WASM_SECTIONS', // packages/spec — parser limit, not config
  'MAX_SPEC_ENTRIES', // packages/spec — parser limit, not config
  'DECODE_LIMITS', // sandbox/simulator — the XDR decode limits, a constant, not config
  'MAX_NODES', // packages/visualiser — diagram size ceiling, not config
  'MIN_EDGES', // packages/visualiser — not-worth-drawing threshold, not config
  'COLLAPSE_THRESHOLD', // packages/visualiser — when function groups collapse, not config
  'MIN_GROUP_SIZE', // packages/visualiser — smallest name-prefix group, not config
  'MAX_RAW_NODES', // packages/visualiser — layout work ceiling, not config
  'MIN_TEXT_PX', // packages/visualiser — smallest rendered text, not config
  'DEFAULT_TYPE_DEPTH', // packages/visualiser — type graph depth drawn, not config
  'LAYOUT_VERSION', // packages/visualiser — layout algorithm version, not config
  'MUTABILITY_PER_FUNCTION', // apps/web/lib/server/diagram.ts — bounded read, not config
  'MUTABILITY_TTL_MS', // apps/web/lib/server/diagram.ts — cache lifetime, not config
  'CALL_GRAPH_WINDOW', // apps/web/lib/server/call-graph-source.ts — bounded read, not config
  'NETWORK_PASSPHRASE', // stellar.toml key the CLI reads, not env
  'SIGNING_KEY', // stellar.toml key the CLI reads, not env
  'WEB_AUTH_ENDPOINT', // stellar.toml key the CLI reads, not env
  'MAX_ACTIVE_API_KEYS', // apps/web/lib/server/account-api-keys.ts — limit constant, not config
  'MAX_API_KEY_NAME', // apps/web/lib/server/account-api-keys.ts — limit constant, not config
  'BAD_REQUEST', // tRPC error code the generated API reference cites, not env
  'PRECONDITION_FAILED', // tRPC error code the generated API reference cites, not env
  'NOT_FOUND', // tRPC error code the generated API reference cites, not env
]);

/** Backticked SCREAMING_SNAKE with an underscore — typical env var citation. */
const ENV_REF_RE = /`([A-Z][A-Z0-9]*_[A-Z0-9_]+)`/g;

const docsVars = new Map(); // var -> [{file,line}]
for (const file of mdFiles) {
  if (isPlanningDoc(file)) continue;
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  lines.forEach((line, idx) => {
    ENV_REF_RE.lastIndex = 0;
    let m;
    while ((m = ENV_REF_RE.exec(line))) {
      const name = m[1];
      if (ENV_ALLOW.has(name) || NOT_ENV_IDENTIFIERS.has(name)) continue;
      if (!docsVars.has(name)) docsVars.set(name, []);
      docsVars.get(name).push({ file, line: idx + 1 });
    }
  });
}

for (const [name, refs] of docsVars) {
  if (!exampleVars.has(name)) {
    const { file, line } = refs[0];
    err(file, line, `env var \`${name}\` referenced in docs but absent from .env.example`);
  }
}

for (const name of exampleVars) {
  if (!docsVars.has(name)) {
    err(
      ENV_EXAMPLE,
      null,
      `env var \`${name}\` in .env.example is not referenced in any tracked *.md`,
    );
  }
}

// ── (c) pnpm / cargo scripts in fences ──────────────────────────────

function loadPackageScripts() {
  const scripts = new Map(); // package name or "" (root) -> Set<script>
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  scripts.set('', new Set(Object.keys(rootPkg.scripts ?? {})));
  scripts.set(rootPkg.name ?? 'signet', new Set(Object.keys(rootPkg.scripts ?? {})));

  function scanPkg(dir) {
    const pkgPath = path.join(dir, 'package.json');
    if (!fs.existsSync(pkgPath)) return;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (pkg.name) scripts.set(pkg.name, new Set(Object.keys(pkg.scripts ?? {})));
  }
  for (const base of ['apps', 'packages', 'examples']) {
    const baseDir = path.join(ROOT, base);
    if (!fs.existsSync(baseDir)) continue;
    for (const ent of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (ent.isDirectory()) scanPkg(path.join(baseDir, ent.name));
    }
  }
  return scripts;
}

const packageScripts = loadPackageScripts();

const PNPM_BUILTINS = new Set([
  'install',
  'i',
  'add',
  'remove',
  'rm',
  'exec',
  'dlx',
  'run',
  'test',
  'start',
  'publish',
  'update',
  'outdated',
  'list',
  'ls',
  'why',
  'store',
  'config',
  'env',
  'fetch',
  'link',
  'unlink',
  'rebuild',
  'prune',
  'audit',
  'approve-builds',
  'create',
  'init',
  'import',
  'deploy',
  'patch',
  'patch-commit',
  'help',
  'recursive',
  'multi',
  '-r',
  '-w',
  '--filter',
  '-F',
  '--dir',
  '-C',
  // Workspace binaries invoked as `pnpm <bin>` rather than package scripts.
  'turbo',
]);

const CARGO_SUBCOMMANDS = new Set([
  'build',
  'test',
  'check',
  'run',
  'clippy',
  'fmt',
  'doc',
  'clean',
  'update',
  'tree',
  'install',
  'uninstall',
  'login',
  'publish',
  'search',
  'owner',
  'package',
  'bench',
  'init',
  'new',
  'add',
  'remove',
  'metadata',
  'fetch',
  'generate-lockfile',
  'locate-project',
  'vendor',
  'verify-project',
  'version',
  'help',
  'audit', // cargo-audit plugin, used in CI
]);

function extractFences(text) {
  const fences = [];
  const lines = text.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    if (/^\s*```/.test(lines[i])) {
      const start = i + 1;
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) i++;
      fences.push({ startLine: start + 1, body: lines.slice(start, i).join('\n') });
    }
    i++;
  }
  return fences;
}

function checkPnpmLine(file, lineNo, line) {
  // Match pnpm invocations; ignore comments after #
  const cleaned = line.replace(/#.*$/, '').trim();
  if (!cleaned.includes('pnpm')) return;

  // pnpm --filter <pkg> <script>
  const filter = cleaned.match(/\bpnpm\s+--filter\s+(\S+)\s+(\S+)/);
  if (filter) {
    const [, pkg, script] = filter;
    if (script.startsWith('-')) return;
    const set = packageScripts.get(pkg);
    if (!set) {
      err(file, lineNo, `pnpm --filter package \`${pkg}\` not found in workspace`);
      return;
    }
    if (!set.has(script) && !PNPM_BUILTINS.has(script)) {
      err(file, lineNo, `pnpm script \`${script}\` not in package.json of \`${pkg}\``);
    }
    return;
  }

  // pnpm run <script>  OR  pnpm <script>
  const run = cleaned.match(/\bpnpm\s+(?:run\s+)?([a-zA-Z][\w:-]*)/);
  if (!run) return;
  const script = run[1];
  if (PNPM_BUILTINS.has(script)) return;
  // composite like db:up / db:down written as `pnpm db:up` / `db:down`
  const root = packageScripts.get('');
  if (!root.has(script)) {
    err(file, lineNo, `pnpm script \`${script}\` not in root package.json`);
  }
}

function checkCargoLine(file, lineNo, line) {
  const cleaned = line.replace(/#.*$/, '').trim();
  if (!cleaned.includes('cargo')) return;

  // cargo <subcommand>
  const m = cleaned.match(/\bcargo\s+([a-zA-Z][\w-]*)/);
  if (!m) return;
  const sub = m[1];
  if (!CARGO_SUBCOMMANDS.has(sub)) {
    err(file, lineNo, `cargo subcommand \`${sub}\` is not a known cargo/workspace command`);
  }

  const mp = cleaned.match(/--manifest-path\s+(\S+)/);
  if (mp) {
    const manifest = path.normalize(path.join(ROOT, mp[1]));
    if (!fs.existsSync(manifest)) {
      err(file, lineNo, `cargo --manifest-path not found → ${mp[1]}`);
    }
  }
}

// Also catch table cells like `pnpm db:up` / `db:down` outside fences (README scripts table)
const PNPM_INLINE_RE = /`pnpm\s+((?:--filter\s+\S+\s+)?[a-zA-Z][\w:-]*)`/g;
const PNPM_TABLE_RE = /`pnpm\s+([^`]+)`/g;

for (const file of mdFiles) {
  if (isPlanningDoc(file)) continue;
  const text = fs.readFileSync(file, 'utf8');
  for (const fence of extractFences(text)) {
    const flines = fence.body.split(/\r?\n/);
    flines.forEach((l, j) => {
      const lineNo = fence.startLine + j;
      // handle `pnpm db:up` / `db:down` style dual commands on one line
      const parts = l.split(/\s+\/\s+/);
      for (const part of parts) {
        checkPnpmLine(file, lineNo, part);
        checkCargoLine(file, lineNo, part);
      }
    });
  }

  // README-style tables: | `pnpm db:up` / `db:down` |
  const lines = text.split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (/^\s*```/.test(line)) return;
    PNPM_TABLE_RE.lastIndex = 0;
    let m;
    while ((m = PNPM_TABLE_RE.exec(line))) {
      const inner = m[1];
      // may be "db:up` / `db:down" after first split — handle full match body
      checkPnpmLine(file, idx + 1, `pnpm ${inner.split('`')[0].trim()}`);
    }
    // bare `db:up` / `db:down` after pnpm in same cell — already covered by first token
    // Match `pnpm db:up` / `db:down` second half
    const dual = line.match(/`pnpm\s+[^`]+`\s*\/\s*`([a-zA-Z][\w:-]*)`/);
    if (dual) {
      const root = packageScripts.get('');
      if (!root.has(dual[1])) {
        err(file, idx + 1, `pnpm script \`${dual[1]}\` not in root package.json`);
      }
    }
  });
}

// ── (d) routes ──────────────────────────────────────────────────────
//
// The inventory is every URL the web app serves, read from its files:
// apps/web/app/**/page.tsx (pages) and **/route.ts (handlers, the API among
// them). Route groups `(…)` are dropped and `[x]` becomes `{x}`. Then:
//   - every public page is in the README "Live site" table, or in
//     PAGE_ROUTE_ALLOW with a reason;
//   - every path a doc writes in inline code as a site route (`/…`, with or
//     without a method) is a route, a prefix of one, or allowlisted below;
//   - every v1 route is named in docs/API_V1.md.

const APP_DIR = path.join(ROOT, 'apps', 'web', 'app');
const LIVE_SITE_DOC = path.join(ROOT, 'README.md');
const API_V1_DOC = path.join(ROOT, 'docs', 'API_V1.md');

/** Next.js files that serve a URL without being a page or a route handler. */
const SPECIAL_ROUTE_FILES = new Map([
  ['sitemap.ts', 'sitemap.xml'],
  ['robots.ts', 'robots.txt'],
  ['opengraph-image.tsx', 'opengraph-image'],
]);

/** `[x]` → `{x}`, `[...x]` / `[[...x]]` → `{...x}`; null for a route group. */
function routeSegment(dirName) {
  if (/^\(.*\)$/.test(dirName)) return null;
  return dirName.replace(
    /^\[\[?(\.\.\.)?([^\]]+)\]\]?$/,
    (_, dots, name) => `{${dots ?? ''}${name}}`,
  );
}

function collectRoutes(dir = APP_DIR, segs = [], out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      // `_x` folders are private (not routed); `@x` are parallel-route slots.
      if (ent.name.startsWith('_') || ent.name.startsWith('@')) continue;
      const seg = routeSegment(ent.name);
      collectRoutes(p, seg === null ? segs : [...segs, seg], out);
      continue;
    }
    let kind = null;
    let routeSegs = segs;
    if (/^page\.(tsx|ts|jsx|js|mdx)$/.test(ent.name)) kind = 'page';
    else if (/^route\.(ts|js)$/.test(ent.name)) kind = 'route';
    else if (SPECIAL_ROUTE_FILES.has(ent.name)) {
      kind = 'route';
      routeSegs = [...segs, SPECIAL_ROUTE_FILES.get(ent.name)];
    }
    if (kind) out.push({ kind, segs: routeSegs, path: `/${routeSegs.join('/')}`, file: p });
  }
  return out;
}

const routes = collectRoutes();
const isParamSeg = (s) => /^\{.+\}$/.test(s);
const isCatchAllSeg = (s) => /^\{\.\.\..+\}$/.test(s);
const PLACEHOLDER_RE = /\{[^}]*\}|<[^>]*>|^:[A-Za-z]\w*$/g;

/**
 * A path as a doc writes it, reduced to segments: the method, query, fragment,
 * a trailing slash and a wildcard tail (`/*`, `/…`, `[/…]`) are dropped.
 * Returns null for something that is not a path at all.
 */
function docPath(raw) {
  let p = raw.replace(/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+/, '').trim();
  if (!p.startsWith('/') || /\s/.test(p)) return null;
  p = p.replace(/[?#].*$/, '');
  p = p.replace(/(\[\/…\]|\/\*|\/…|…|\*)$/, '');
  p = p.replace(/\/+$/, '') || '/';
  return p;
}

/** One doc segment against one inventory segment. A placeholder matches only a dynamic segment. */
function segMatches(docSeg, routeSeg) {
  if (isParamSeg(routeSeg)) return true;
  if (!/[{<]|^:/.test(docSeg)) return docSeg === routeSeg;
  // A bare placeholder (`{x}`, `<x>`, `:x`) is a dynamic segment, never a literal one.
  if (docSeg.replace(PLACEHOLDER_RE, '') === '') return false;
  // A placeholder with text around it, such as `{name}.svg`, matches the literals it can spell.
  const re = new RegExp(
    `^${docSeg
      .split(PLACEHOLDER_RE)
      .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('[^/]+')}$`,
  );
  return re.test(routeSeg);
}

/** True when `docSegs` is a route, or a directory prefix of one (a base path such as `/api/v1`). */
function pathMatches(docSegs, route, { exact = false } = {}) {
  for (let i = 0; i < docSegs.length; i++) {
    const rs = route.segs[i];
    if (rs === undefined) return false;
    if (isCatchAllSeg(rs)) return true;
    if (!segMatches(docSegs[i], rs)) return false;
  }
  if (docSegs.length === route.segs.length) return true;
  return !exact || (route.segs.length === docSegs.length + 1 && isCatchAllSeg(route.segs.at(-1)));
}

const segsOf = (p) => p.split('/').filter(Boolean);

/**
 * Paths the middleware serves without a file of their own (lib/routing.ts):
 * `/@{handle}/…` and the bare `/{handle}/…` resolve to the profile surface.
 */
function resolveAlias(p) {
  const segs = segsOf(p);
  if (segs[0]?.startsWith('@'))
    return `/p/${segs[0].slice(1) || '{handle}'}/${segs.slice(1).join('/')}`.replace(/\/$/, '');
  if (segs[0] && /^\{[^}]+\}$/.test(segs[0])) return `/p/${segs.join('/')}`;
  return p;
}

/**
 * Pages the README "Live site" table leaves out on purpose. A prefix covers
 * the pages under it.
 */
const PAGE_ROUTE_ALLOW = [
  { prefix: '/upgrade', reason: 'one page per bundle hash, reached from a report link' },
  { prefix: '/evidence', reason: 'listed once its evidence loader lands' },
  { prefix: '/verify', reason: 'paste box; listed once the verdict page it redirects to ships' },
  { prefix: '/app', reason: 'the signed-in dashboard, not a public page' },
  { prefix: '/profile', reason: 'legacy profile paths, kept so old links resolve' },
  {
    prefix: '/p/{handle}/contract/{address}/',
    reason: "the contract page's tabs and embed, listed with the contract page",
  },
  { prefix: '/docs/api/{operationId}', reason: 'one page per operation of /docs/api' },
  { prefix: '/docs', reason: 'decision for P: the docs index is not in the Live site table' },
  {
    prefix: '/link',
    reason: 'decision for P: reached from the CLI link flow (docs/CLI.md), not browsed to',
  },
];

/** Site paths docs describe before they ship. Remove an entry once its route exists. */
const PLANNED_ROUTES = [
  {
    path: '/api/v1/contracts/{address}/provenance',
    reason: 'planned, marked so in API_V1.md (#1162)',
  },
  {
    path: '/api/v2',
    reason: 'the next major API version, named by the versioning policy in docs/API_V1.md',
  },
  {
    path: '/contract/{address}',
    reason: 'a handle-less contract page, proposed and not built (CONTRACT_VISUALISER_DESIGN.md)',
  },
];

/**
 * Inline-code paths that are not this site's routes. A prefix covers the
 * paths under it.
 */
const NOT_SITE_PATHS = [
  { prefix: '/submissions', reason: "the verifier's out-of-band intake server" },
  { prefix: '/healthz', reason: "the indexer's opt-in metrics server" },
  { prefix: '/metrics', reason: "the indexer's and verifier's metrics servers" },
  { prefix: '/accounts/', reason: 'Horizon API' },
  { prefix: '/transactions/', reason: 'Horizon API' },
  { prefix: '/operations/', reason: 'Horizon API' },
  { prefix: '/tmp/', reason: 'a file path' },
  { prefix: '/user', file: 'docs/GITHUB_IDENTITY_DESIGN.md', reason: 'GitHub REST API' },
  { prefix: '/api/events', file: 'docs/SANDBOX.md', reason: 'the local `signet dev` server' },
  {
    prefix: '/fetch',
    file: 'packages/spec/README.md',
    reason: 'the `@signet/spec/fetch` entry point',
  },
];

/** v1 routes docs/API_V1.md does not name yet. #1185 writes the entries; remove each as it lands. */
const V1_UNDOCUMENTED = [
  '/api/v1/contracts/{address}/spec',
  '/api/v1/health',
  '/api/v1/openapi.json',
  '/api/v1/profiles/{handle}',
  '/api/v1/registry/stats',
  '/api/v1/resolve/{handle}',
  '/api/v1/specs/{wasmHash}',
];

/** Docs that record routes as they were, not as they are. */
const HISTORICAL_DOCS = new Set(['CHANGELOG.md', 'BUILD_REPORT.md']);

const startsWithSeg = (p, prefix) =>
  prefix.endsWith('/')
    ? p.startsWith(prefix) || `${p}/` === prefix
    : p === prefix || p.startsWith(`${prefix}/`);

function siteRouteFor(p) {
  const segs = segsOf(resolveAlias(p));
  return routes.find((r) => pathMatches(segs, r));
}

// Paths in inline code, outside fences.
const INLINE_PATH_RE = /`((?:(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) )?\/[^`\s]*)`/g;

function inlinePaths(text) {
  const out = [];
  let inFence = false;
  text.split(/\r?\n/).forEach((line, idx) => {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    for (const m of line.matchAll(INLINE_PATH_RE)) {
      const p = docPath(m[1]);
      if (p) out.push({ raw: m[1], path: p, line: idx + 1 });
    }
  });
  return out;
}

if (routes.length) {
  // Every documented site path is a route.
  for (const file of mdFiles) {
    if (isPlanningDoc(file) || HISTORICAL_DOCS.has(rel(file))) continue;
    for (const { raw, path: p, line } of inlinePaths(fs.readFileSync(file, 'utf8'))) {
      if (
        NOT_SITE_PATHS.some((a) => (!a.file || a.file === rel(file)) && startsWithSeg(p, a.prefix))
      )
        continue;
      if (siteRouteFor(p)) continue;
      if (PLANNED_ROUTES.some((a) => pathMatches(segsOf(p), { segs: segsOf(a.path) }))) continue;
      err(
        file,
        line,
        `\`${raw}\` is not a route of apps/web/app (fix the path, or add it to PLANNED_ROUTES or NOT_SITE_PATHS)`,
      );
    }
  }

  // A planned path that now has a route is no longer planned.
  for (const planned of PLANNED_ROUTES) {
    const r = routes.find((route) => pathMatches(segsOf(planned.path), route, { exact: true }));
    if (r)
      err(
        path.join(ROOT, 'scripts', 'check-docs.mjs'),
        0,
        `PLANNED_ROUTES lists ${planned.path}, which ${rel(r.file)} now serves: remove it`,
      );
  }

  // Every public page is in the README "Live site" table.
  const readme = fs.existsSync(LIVE_SITE_DOC)
    ? fs.readFileSync(LIVE_SITE_DOC, 'utf8').split(/\r?\n/)
    : [];
  const liveStart = readme.findIndex((l) => /^##\s+Live site\s*$/.test(l));
  const liveRows = [];
  if (liveStart >= 0) {
    for (let i = liveStart + 1; i < readme.length && !/^##\s/.test(readme[i]); i++) {
      const cell = readme[i].match(/^\|\s*`([^`]+)`\s*\|/);
      if (cell && docPath(cell[1])) liveRows.push(segsOf(docPath(cell[1])));
    }
  }
  for (const page of routes.filter((r) => r.kind === 'page')) {
    if (PAGE_ROUTE_ALLOW.some((a) => startsWithSeg(page.path, a.prefix))) continue;
    if (liveRows.some((segs) => pathMatches(segs, page, { exact: true }))) continue;
    err(
      LIVE_SITE_DOC,
      liveStart >= 0 ? liveStart + 1 : 0,
      `page ${page.path} (${rel(page.file)}) is not in the "Live site" table (add a row, or a reason to PAGE_ROUTE_ALLOW)`,
    );
  }

  // Every v1 route is named in docs/API_V1.md.
  const v1Named = fs.existsSync(API_V1_DOC)
    ? inlinePaths(fs.readFileSync(API_V1_DOC, 'utf8')).map((p) => segsOf(p.path))
    : [];
  for (const r of routes.filter(
    (route) => route.kind === 'route' && route.path.startsWith('/api/v1/'),
  )) {
    const named = v1Named.some((segs) => pathMatches(segs, r, { exact: true }));
    const pending = V1_UNDOCUMENTED.includes(r.path);
    if (named && pending) {
      err(
        API_V1_DOC,
        0,
        `v1 route ${r.path} is named now: remove it from V1_UNDOCUMENTED in scripts/check-docs.mjs`,
      );
    } else if (!named && !pending) {
      err(API_V1_DOC, 0, `v1 route ${r.path} (${rel(r.file)}) is not named in this file`);
    }
  }
}

// ── report ──────────────────────────────────────────────────────────

if (errors.length) {
  console.error(`docs check failed (${errors.length} issue${errors.length === 1 ? '' : 's'}):\n`);
  for (const e of errors) console.error(`  ${e}`);
  process.exit(1);
}

console.log(
  `docs check ok — ${mdFiles.length} markdown files, ${exampleVars.size} env vars, ${routes.length} routes, no drift`,
);
