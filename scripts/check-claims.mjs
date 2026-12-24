#!/usr/bin/env node
/**
 * Factual-claims drift guard for the docs.
 *
 * Modes:
 *   --offline  (runs in the `docs` CI job on every PR):
 *     every contract id, 64-hex hash and live-site URL in README.md,
 *     ARCHITECTURE.md, CHANGELOG.md and docs/JUDGE_QUICKSTART.md must be
 *     covered by an entry; every entry's `text` must still appear in its doc;
 *     allowlist covers ids that are only examples. Ignores `TBD` placeholders.
 *   --release  (run before release):
 *     runs all offline checks and also fails on any `TBD` placeholder in
 *     scanned docs (e.g. `docs/JUDGE_QUICKSTART.md`).
 *   Live (default): run every entry, print a table of id, ok or drift, and
 *     the reason, exit 1 on any drift. Needs `pnpm install` (node_modules)
 *     and network.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CLAIMS_PATH = path.join(ROOT, 'docs', 'claims.json');
export const SCANNED_DOCS = ['README.md', 'ARCHITECTURE.md', 'CHANGELOG.md', 'docs/JUDGE_QUICKSTART.md'];

// Known example ids cited in scripts/keepalive-contract.mjs that are not deployed contracts.
export const ALLOWLIST = new Set([
  'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
]);

// Hosts treated as "live-site" URLs that must be covered by an entry.
export const LIVE_SITE_HOSTS = new Set([
  'signet-web-pearl.vercel.app',
  'localhost',
  '127.0.0.1',
]);

const CONTRACT_ID_RE = /C[A-Z2-7]{55}/g;
const HASH64_RE = /\b[0-9a-f]{64}\b/g;
const URL_RE = /https?:\/\/[^\s`)\]><]+/g;
const TBD_RE = /\bTBD\b/;

export function readClaims() {
  if (!fs.existsSync(CLAIMS_PATH)) {
    console.error(`Missing ${CLAIMS_PATH}`);
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(CLAIMS_PATH, 'utf8'));
}

/** Scan a document for contract ids, 64-hex hashes and URLs. */
function scanDoc(content) {
  const ids = new Set();
  const hashes = new Set();
  const urls = new Set();
  let m;
  while ((m = CONTRACT_ID_RE.exec(content)) !== null) ids.add(m[0]);
  while ((m = HASH64_RE.exec(content)) !== null) hashes.add(m[0].toLowerCase());
  while ((m = URL_RE.exec(content)) !== null) {
    try {
      new URL(m[0]); // validate
      urls.add(m[0]);
    } catch { urls.add(m[0]); }
  }
  return { ids, hashes, urls };
}

/** Whether an entry covers a token. */
function coversToken(entry, token) {
  if (entry.kind === 'contract') {
    return entry.contractId === token || entry.wasmHash === token;
  }
  if (entry.kind === 'url') {
    return entry.url === token;
  }
  return entry.text === token;
}

/** Offline checks: every token in docs is covered by an entry, every text present.
 * Missing docs are silently skipped. When `release` is true, any `TBD` placeholder fails. */
export function offlineCheck({ root = ROOT, docs = SCANNED_DOCS, claims, release = false }) {
  const errors = [];
  const entries = claims ?? readClaims();

  for (const doc of docs) {
    const filePath = path.join(root, doc);
    if (!fs.existsSync(filePath)) continue; // silently skip missing docs
    const content = fs.readFileSync(filePath, 'utf8');
    if (release && TBD_RE.test(content)) {
      errors.push(`${doc}: contains unresolved TBD placeholder`);
    }
    const { ids, hashes, urls } = scanDoc(content);
    for (const id of ids) {
      if (ALLOWLIST.has(id)) continue;
      if (!entries.some((e) => coversToken(e, id))) {
        errors.push(`${doc}: contract id ${id} not covered by any claim`);
      }
    }
    for (const hash of hashes) {
      if (!entries.some((e) => coversToken(e, hash))) {
        errors.push(`${doc}: hash ${hash} not covered by any claim`);
      }
    }
    for (const url of urls) {
      const host = new URL(url).host;
      if (!LIVE_SITE_HOSTS.has(host)) continue; // ignore reference URLs (github.com, etc.)
      if (!entries.some((e) => coversToken(e, url))) {
        errors.push(`${doc}: url ${url} not covered by any claim`);
      }
    }
  }

  for (const entry of entries) {
    const filePath = path.join(root, entry.doc);
    if (!fs.existsSync(filePath)) continue; // silently skip missing docs
    const content = fs.readFileSync(filePath, 'utf8');
    if (entry.text && !content.includes(entry.text)) {
      errors.push(`${entry.id}: text no longer appears in ${entry.doc}`);
    }
  }

  return errors;
}

/** Check a contract claim against live Soroban RPC data. */
export async function checkContract(entry, fetchImpl) {
  const rpcUrl = entry.network === 'testnet'
    ? 'https://soroban-testnet.stellar.org'
    : 'https://soroban-mainnet.stellar.org';
  // pnpm does not hoist the SDK to the root, so resolve it through a workspace
  // package that depends on it.
  const { createRequire } = await import('node:module');
  const { Contract, xdr } = createRequire(new URL('../apps/web/package.json', import.meta.url))(
    '@stellar/stellar-sdk',
  );
  const keyXdr = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Contract(entry.contractId).address().toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    })
  );
  const res = await fetchImpl(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getLedgerEntries', params: { keys: [keyXdr.toXDR('base64')] } }),
  });
  const body = await res.json();
  const e = body?.result?.entries?.[0];
  if (!e) return { ok: false, reason: 'no instance entry found' };
  const latest = Number(body.result?.latestLedger);
  const liveUntil = Number(e.liveUntilLedgerSeq);
  if (!Number.isFinite(liveUntil) || !Number.isFinite(latest) || liveUntil <= latest) {
    return { ok: false, reason: 'instance entry is not live' };
  }
  if (entry.wasmHash) {
    // The RPC answers with base64 XDR.
    const instance =
      typeof e.xdr === 'string'
        ? xdr.LedgerEntryData.fromXDR(e.xdr, 'base64').contractData().val().instance()
        : e.xdr;
    const exe = instance?.executable?.();
    const hash = exe ? exe.wasmHash()?.toString('hex') : undefined;
    if (hash !== entry.wasmHash.toLowerCase()) {
      return { ok: false, reason: `wasm hash drift: on-chain ${hash}, docs ${entry.wasmHash}` };
    }
  }
  return { ok: true };
}

/** Check a tx claim against Horizon. */
export async function checkTx(entry, fetchImpl) {
  const HORIZON_URLS = {
    testnet: 'https://horizon-testnet.stellar.org',
    mainnet: 'https://horizon-mainnet.stellar.org',
  };
  const url = `${HORIZON_URLS[entry.network] || 'https://horizon-testnet.stellar.org'}/transactions/${entry.hash}`;
  const res = await fetchImpl(url);
  if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
  const body = await res.json();
  if (body?.status !== 'SUCCESS') return { ok: false, reason: 'transaction not successful' };
  return { ok: true };
}

/** Check a url claim against a live URL. */
export async function checkUrl(entry, fetchImpl) {
  const res = await fetchImpl(entry.url);
  const wantStatus = entry.status ?? 200;
  if (res.status !== wantStatus) return { ok: false, reason: `status ${res.status}, want ${wantStatus}` };
  if (entry.bodySubstring) {
    const text = await res.text();
    if (!text.includes(entry.bodySubstring)) return { ok: false, reason: 'body substring missing' };
  }
  return { ok: true };
}

/** Check a health claim against /api/v1/health. */
export async function checkHealth(entry, fetchImpl) {
  const base = entry.baseUrl ?? 'https://signet-web-pearl.vercel.app';
  const res = await fetchImpl(`${base}${entry.path ?? '/api/v1/health'}`);
  if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
  const body = await res.json();
  const actual = body?.[entry.field];
  if (actual !== entry.value) return { ok: false, reason: `field mismatch: ${entry.field} is ${JSON.stringify(actual)}, want ${JSON.stringify(entry.value)}` };
  return { ok: true };
}

/** Check an npm claim against the npm registry. */
export async function checkNpm(entry, fetchImpl) {
  const pkg = encodeURIComponent(entry.package.replace('/', '%2F'));
  const res = await fetchImpl(`https://registry.npmjs.org/${pkg}`);
  if (entry.present) {
    if (res.status === 404) return { ok: false, reason: `package ${pkg} not found on npm` };
    const body = await res.json();
    const tags = body['dist-tags'] ?? body.distTags ?? {};
    if (entry.version && tags.latest !== entry.version) return { ok: false, reason: `latest dist-tag differs` };
    return { ok: true };
  }
  if (res.status === 200) return { ok: false, reason: `package ${pkg} unexpectedly on npm` };
  return { ok: true };
}

/** Check a release claim against GitHub releases. */
export async function checkRelease(entry, fetchImpl) {
  const repo = entry.repo ?? 'blockchain-maxis/signet';
  const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/tags/${entry.tag}`);
  if (res.status === 404) return { ok: false, reason: `release tag ${entry.tag} not found` };
  if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
  return { ok: true };
}

/** Main entry point. */
export async function main(argv = process.argv.slice(2), fetchImpl = globalThis.fetch, log = console.log, errorLog = console.error) {
  const isOffline = argv.includes('--offline');
  const isRelease = argv.includes('--release');
  const claims = readClaims();

  if (isOffline || isRelease) {
    const errors = offlineCheck({ root: ROOT, docs: SCANNED_DOCS, claims, release: isRelease });
    if (errors.length > 0) {
      errorLog(errors.join('\n'));
      process.exit(1);
    }
    log(
      `${isRelease ? 'Release' : 'Offline'} claims check OK (${claims.length} entries, ${SCANNED_DOCS.length} docs)`,
    );
    return;
  }

  const results = [];
  for (const entry of claims) {
    try {
      switch (entry.kind) {
        case 'contract':
          results.push(await checkContract(entry, fetchImpl));
          break;
        case 'tx':
          results.push(await checkTx(entry, fetchImpl));
          break;
        case 'url':
          results.push(await checkUrl(entry, fetchImpl));
          break;
        case 'health':
          results.push(await checkHealth(entry, fetchImpl));
          break;
        case 'npm':
          results.push(await checkNpm(entry, fetchImpl));
          break;
        case 'release':
          results.push(await checkRelease(entry, fetchImpl));
          break;
        default:
          results.push({ ok: true });
      }
    } catch (err) {
      results.push({ ok: false, reason: err.message });
    }
  }

  const allOk = results.every((r) => r.ok);
  const driftReasons = results.filter((r) => !r.ok).map((r) => r.reason);

  console.log(JSON.stringify(results));
  if (!allOk) {
    errorLog('Drift detected:', driftReasons);
    process.exit(1);
  }
  log('All claims verified.');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
