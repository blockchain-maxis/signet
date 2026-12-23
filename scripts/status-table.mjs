#!/usr/bin/env node
/**
 * Generates the README's Status table from live checks (#1243), so the table
 * is correct when it is produced and shows when it drifts.
 *
 * docs/status.json lists the rows, the docs/claims.json entries (#1226) that
 * decide each row's state, and the words for every state a row can be in.
 * `{name}` in those words is filled in from the check.
 *
 *   node scripts/status-table.mjs
 *       Run the checks and print the table between `<!-- status:start -->`
 *       and `<!-- status:end -->`, with a "Checked <UTC timestamp>" line.
 *
 *   node scripts/status-table.mjs --check <file>
 *       Compare the block between those markers in <file> with a fresh run
 *       and exit 1 if any row's state differs. Only the state is compared:
 *       the timestamp and the values inside a state's words ("2 minutes",
 *       a version) change from run to run. With no markers in <file>, print
 *       "no generated block" and exit 0.
 *
 * Where the data comes from:
 *   contract rows         Soroban RPC, the contract's instance entry
 *   web app row           the claimed URL
 *   indexer and database  /api/v1/health: `indexer` and `checks.db`
 *   CLI and SDK rows      the npm registry
 *
 * Needs network, and `pnpm install` for @stellar/stellar-sdk.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const STATUS_PATH = path.join(ROOT, 'docs', 'status.json');
export const CLAIMS_PATH = path.join(ROOT, 'docs', 'claims.json');

export const START_MARKER = '<!-- status:start -->';
export const END_MARKER = '<!-- status:end -->';

const RPC_URLS = {
  testnet: 'https://soroban-testnet.stellar.org',
  mainnet: 'https://soroban-mainnet.stellar.org',
};

const HEADER = ['| Component | Network / host | State |', '|-----------|----------------|-------|'];

/** Read docs/status.json and docs/claims.json, and resolve each row's claims. */
export function loadConfig({ statusPath = STATUS_PATH, claimsPath = CLAIMS_PATH } = {}) {
  const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
  const claims = JSON.parse(fs.readFileSync(claimsPath, 'utf8'));
  const byId = new Map(claims.map((c) => [c.id, c]));
  const rows = status.rows.map((row) => {
    const resolved = row.claims.map((id) => {
      const claim = byId.get(id);
      if (!claim)
        throw new Error(
          `docs/status.json: "${row.component}" names claim "${id}", which docs/claims.json does not have`,
        );
      return claim;
    });
    if (!row.states.unknown)
      throw new Error(`docs/status.json: "${row.component}" has no "unknown" state`);
    return { ...row, resolved };
  });
  return rows;
}

/** "2 minutes", "1 hour", "45 seconds". */
export function formatAge(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const unit = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (s < 60) return unit(s, 'second');
  if (s < 3600) return unit(Math.floor(s / 60), 'minute');
  if (s < 86400) return unit(Math.floor(s / 3600), 'hour');
  return unit(Math.floor(s / 86400), 'day');
}

function errorReason(err) {
  const cause = err?.cause?.code ?? err?.cause?.message;
  return cause ? `${err.message} (${cause})` : String(err?.message ?? err);
}

/** The deployment's /api/v1/health body (`data`), fetched once per run. */
function healthReader(fetchImpl) {
  const cache = new Map();
  return (baseUrl) => {
    if (!cache.has(baseUrl)) {
      cache.set(
        baseUrl,
        (async () => {
          const res = await fetchImpl(`${baseUrl}/api/v1/health`);
          if (!res.ok) throw new Error(`/api/v1/health answered HTTP ${res.status}`);
          const body = await res.json();
          return body?.data ?? body;
        })(),
      );
    }
    return cache.get(baseUrl);
  };
}

function claimOfKind(row, kind) {
  const claim = row.resolved.find((c) => c.kind === kind);
  if (!claim) throw new Error(`docs/status.json: "${row.component}" needs a "${kind}" claim`);
  return claim;
}

function baseUrlOf(row) {
  return new URL(claimOfKind(row, 'url').url).origin;
}

async function probeContract(row, fetchImpl) {
  const contracts = row.resolved.filter((c) => c.kind === 'contract');
  if (contracts.length === 0) return { state: 'not-claimed', values: {} };
  const { contractId, network } = contracts[0];
  const wantWasm = contracts.find((c) => c.wasmHash)?.wasmHash?.toLowerCase();
  const values = { contractId, network };

  // pnpm does not hoist the SDK to the root, so resolve it through a
  // workspace package that depends on it (as scripts/check-claims.mjs does).
  const { Contract, xdr } = createRequire(new URL('../apps/web/package.json', import.meta.url))(
    '@stellar/stellar-sdk',
  );
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Contract(contractId).address().toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
  const res = await fetchImpl(RPC_URLS[network] ?? RPC_URLS.testnet, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getLedgerEntries',
      params: { keys: [key.toXDR('base64')] },
    }),
  });
  const body = await res.json();
  if (body?.error)
    throw new Error(`RPC error: ${body.error.message ?? JSON.stringify(body.error)}`);
  const entry = body?.result?.entries?.[0];
  if (!entry) return { state: 'missing', values };
  const latest = Number(body.result.latestLedger);
  const liveUntil = Number(entry.liveUntilLedgerSeq);
  if (!(liveUntil > latest)) return { state: 'archived', values };
  if (wantWasm) {
    const instance = xdr.LedgerEntryData.fromXDR(entry.xdr, 'base64')
      .contractData()
      .val()
      .instance();
    const wasmHash = instance.executable().wasmHash().toString('hex');
    if (wasmHash !== wantWasm) return { state: 'wasm-drift', values: { ...values, wasmHash } };
  }
  return { state: 'deployed', values };
}

async function probeUrl(row, fetchImpl) {
  const claim = claimOfKind(row, 'url');
  const res = await fetchImpl(claim.url);
  const values = { url: claim.url, status: res.status };
  return { state: res.status === (claim.status ?? 200) ? 'up' : 'down', values };
}

async function probeIndexer(row, _fetchImpl, readHealth) {
  const health = await readHealth(baseUrlOf(row));
  const indexer = health?.indexer;
  if (!indexer || indexer.status === 'skipped') return { state: 'not-provisioned', values: {} };
  const age = typeof indexer.lagSeconds === 'number' ? formatAge(indexer.lagSeconds) : undefined;
  if (indexer.status === 'up') return { state: 'running', values: { age } };
  if (indexer.status === 'down' && indexer.lastTickAt) return { state: 'stale', values: { age } };
  if (indexer.status === 'down') return { state: 'down', values: {} };
  throw new Error(`unexpected indexer status ${JSON.stringify(indexer.status)}`);
}

async function probeDatabase(row, _fetchImpl, readHealth) {
  const health = await readHealth(baseUrlOf(row));
  const db = health?.checks?.db;
  if (db === 'up') return { state: 'up', values: {} };
  if (db === 'down') return { state: 'down', values: {} };
  if (db === 'skipped') return { state: 'not-provisioned', values: {} };
  throw new Error(`unexpected checks.db ${JSON.stringify(db)}`);
}

async function probeNpm(row, fetchImpl) {
  const claim = claimOfKind(row, 'npm');
  const res = await fetchImpl(`https://registry.npmjs.org/${encodeURIComponent(claim.package)}`);
  if (res.status === 404) return { state: 'not-published', values: { package: claim.package } };
  if (!res.ok) throw new Error(`npm registry answered HTTP ${res.status}`);
  const body = await res.json();
  const version = body?.['dist-tags']?.latest ?? 'with no latest tag';
  return { state: 'published', values: { package: claim.package, version } };
}

const PROBES = {
  contract: probeContract,
  url: probeUrl,
  indexer: probeIndexer,
  database: probeDatabase,
  npm: probeNpm,
};

/** Run every row's check. A check that cannot run gives the row's `unknown` state. */
export async function runChecks(rows, fetchImpl) {
  const readHealth = healthReader(fetchImpl);
  const results = [];
  for (const row of rows) {
    const probe = PROBES[row.probe];
    if (!probe)
      throw new Error(`docs/status.json: "${row.component}" has unknown probe "${row.probe}"`);
    let result;
    try {
      result = await probe(row, fetchImpl, readHealth);
    } catch (err) {
      result = { state: 'unknown', values: { reason: errorReason(err) } };
    }
    if (!row.states[result.state]) {
      throw new Error(
        `docs/status.json: "${row.component}" has no words for state "${result.state}"`,
      );
    }
    results.push(result);
  }
  return results;
}

function fill(template, values) {
  return template.replace(/\{(\w+)\}/g, (_, name) => String(values[name] ?? `{${name}}`));
}

// A table cell is one line, and a pipe inside it must not end the cell.
const escapeCell = (text) => text.replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|');

/** The markdown block, markers included. */
export function render(rows, results, now) {
  const stamp = new Date(now).toISOString().slice(0, 16).replace('T', ' ');
  const lines = rows.map((row, i) => {
    const words = fill(row.states[results[i].state], results[i].values);
    return `| ${escapeCell(row.component)} | ${escapeCell(row.where)} | ${escapeCell(words)} |`;
  });
  return [
    START_MARKER,
    ...HEADER,
    ...lines,
    '',
    `Checked ${stamp} UTC by \`node scripts/status-table.mjs\`.`,
    END_MARKER,
  ].join('\n');
}

function splitCells(line) {
  return line
    .replace(/^\|/, '')
    .replace(/\|\s*$/, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, '|'));
}

/** The table rows inside the markers, or `{ found: false }` with no markers. */
export function parseBlock(text) {
  const start = text.indexOf(START_MARKER);
  const end = text.indexOf(END_MARKER);
  if (start === -1 && end === -1) return { found: false };
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`the ${START_MARKER} / ${END_MARKER} markers are unpaired or out of order`);
  }
  const rows = text
    .slice(start + START_MARKER.length, end)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('|') && !/^\|[\s:|-]+\|$/.test(line))
    .slice(1) // the header row
    .map(splitCells)
    .map(([component, where, words]) => ({ component, where, words }));
  return { found: true, rows };
}

/** Which of a row's states produced these words, or undefined. */
export function stateOf(row, words) {
  for (const [state, template] of Object.entries(row.states)) {
    const pattern = template
      .split(/\{\w+\}/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.+?');
    if (new RegExp(`^${pattern}$`).test(words)) return state;
  }
  return undefined;
}

/** Each difference between the block and a fresh run, in words. */
export function compareBlock(rows, results, blockRows) {
  const differences = [];
  const seen = new Set();
  rows.forEach((row, i) => {
    const label = `${row.component} (${row.where})`;
    const found = blockRows.find((b) => b.component === row.component && b.where === row.where);
    if (!found) {
      differences.push(`${label}: missing from the block`);
      return;
    }
    seen.add(found);
    const live = results[i].state;
    const written = stateOf(row, found.words);
    if (written === undefined) {
      differences.push(
        `${label}: the block's words are not one of this row's states: "${found.words}"`,
      );
    } else if (live === 'unknown') {
      differences.push(`${label}: could not be checked (${results[i].values.reason})`);
    } else if (written !== live) {
      differences.push(`${label}: the block says "${written}", the live check says "${live}"`);
    }
  });
  for (const extra of blockRows.filter((b) => !seen.has(b))) {
    differences.push(
      `${extra.component} (${extra.where}): in the block but not in docs/status.json`,
    );
  }
  return differences;
}

/** Returns the exit code. */
export async function main(
  argv = process.argv.slice(2),
  {
    fetchImpl = globalThis.fetch,
    now = Date.now(),
    log = console.log,
    errorLog = console.error,
    statusPath,
    claimsPath,
  } = {},
) {
  const checkIndex = argv.indexOf('--check');
  const checkFile = checkIndex === -1 ? undefined : argv[checkIndex + 1];
  if (checkIndex !== -1 && !checkFile) {
    errorLog('usage: node scripts/status-table.mjs [--check <file>]');
    return 2;
  }

  let block;
  if (checkFile) {
    block = parseBlock(fs.readFileSync(checkFile, 'utf8'));
    if (!block.found) {
      log(`${checkFile}: no generated block`);
      return 0;
    }
  }

  const rows = loadConfig({ statusPath, claimsPath });
  const results = await runChecks(rows, fetchImpl);

  if (!checkFile) {
    log(render(rows, results, now));
    return 0;
  }

  const differences = compareBlock(rows, results, block.rows);
  if (differences.length > 0) {
    errorLog(
      `${checkFile}: the status block differs from the live checks:\n- ${differences.join('\n- ')}`,
    );
    return 1;
  }
  log(`${checkFile}: the status block matches the live checks (${rows.length} rows)`);
  return 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
