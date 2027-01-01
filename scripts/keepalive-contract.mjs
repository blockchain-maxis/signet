#!/usr/bin/env node
/**
 * Identity Registry storage keep-alive & archival report.
 *
 * Soroban persistent entries expire when their TTL lapses: handle bindings
 * (`DataKey::Owner(handle)`, `DataKey::Handle(wallet)`) and the contract
 * instance (`Admin` + `Count`), which is the entry whose archival makes *every*
 * entry point — `claim` included — fail. The contract bumps those TTLs whenever
 * it is **invoked**, but a simulated read discards its footprint and extends
 * nothing (see `IdentityRegistry::bump_instance` and docs/DEPLOYMENT.md §11),
 * so a registry whose traffic is all view-simulations still needs a real
 * transaction to stay alive.
 *
 * This script builds a read-only footprint from the instance key and, for each
 * handle, `DataKey::Owner(handle)` plus (once the owner is known)
 * `DataKey::Handle(wallet)`, then:
 *
 *   - with `KEEPALIVE_SECRET`: simulates the footprint for resources, signs an
 *     `ExtendFootprintTTL` operation over the entries that actually exist,
 *     submits it and waits for the result. Entries are only reported as
 *     extended when their key is in the submitted footprint;
 *   - without it: reports only — each live entry's `liveUntilLedgerSeq` and
 *     ledgers remaining, handles that are unbound, and entries that need
 *     restoring. Nothing is submitted and nothing is called "bumped".
 *
 * Usage:
 *   node scripts/keepalive-contract.mjs --instance-only
 *   node scripts/keepalive-contract.mjs <handle1> [handle2] ...
 *   node scripts/keepalive-contract.mjs --handles-from <site origin>
 *   KEEPALIVE_SECRET=S... node scripts/keepalive-contract.mjs <handle1> ...
 *
 * `--handles-from` pages `GET /api/v1/profiles` on a deployment and sweeps every
 * handle it lists. `--min-days <n>` makes the run fail (exit 2) when any live
 * entry has fewer than `n` days left afterwards; with a key, entries are then
 * extended to `n + 30` days so that the next runs can meet it.
 *
 * Extensions are sent in batches, because one transaction can only name a
 * limited number of ledger entries and each handle has two.
 *
 * Env:
 *   SOROBAN_RPC_URL                    Soroban RPC endpoint (default: testnet)
 *   REGISTRY_CONTRACT_ID               Identity Registry contract id
 *   NEXT_PUBLIC_IDENTITY_REGISTRY_ID   (fallback for the above)
 *   KEEPALIVE_SECRET                   Funded S... key that signs the extension.
 *                                      Unset = report mode.
 *
 * The contract id has no default on purpose: the testnet native XLM SAC
 * (`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`) used to be the
 * fallback here, and resolving against the SAC fails for every handle.
 *
 * Exit status: 1 when an entry is archived (restore it first — see
 * docs/DEPLOYMENT.md §11), when a submission fails, when the handle list cannot
 * be read, or when usage is wrong; 2 when `--min-days` is given and a live entry
 * has fewer days left (and nothing else failed); 0 otherwise.
 */

/* global AbortSignal */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';

/** ~30 days at ~5s per ledger: the window the contract's own bumps use. */
export const EXTEND_TO_LEDGERS = 518_400;

/** Ledgers in a day at ~5s each. */
export const LEDGERS_PER_DAY = 17_280;

/** How far past `--min-days` an extension reaches, in days. */
const EXTEND_MARGIN_DAYS = 30;

/** The network keeps an entry for at most ~180 days, so the threshold plus the margin must fit. */
export const MAX_MIN_DAYS = 149;

/** Ledger keys per `ExtendFootprintTTL`: well under the network's footprint limit (400). */
export const FOOTPRINT_BATCH = 100;

/**
 * Page size for `list_verifiers` and `list` on `attestation-registry`
 * (`MAX_PAGE = 7` in packages/contracts/attestation-registry/src/lib.rs).
 */
export const ATTESTATION_PAGE_SIZE = 7;

/** Persistent `DataKey` tuple variant names from attestation-registry `src/lib.rs`. */
export const ATTESTATION_DATA_KEY_VARIANTS = {
  verifier: 'Verifier',
  verifierAt: 'VerifierAt',
  verifierSlot: 'VerifierSlot',
  index: 'Index',
  record: 'Record',
};

/** `Method` union variant names from attestation-registry `spec.json`. */
export const ATTESTATION_METHODS = [
  'Sep58Rebuild',
  'Sep55Attestation',
  'OutOfBand',
  'UpgradeCheck',
];

/** `GET /api/v1/profiles` page size: the largest the API allows. */
const PROFILES_PAGE_SIZE = 100;

/** A stop for a server that never stops handing out cursors: 1,000,000 handles. */
const MAX_PROFILE_PAGES = 10_000;

const FETCH_TIMEOUT_MS = 30_000;

export const DEFAULT_RPC_URL = 'https://soroban-testnet.stellar.org';

/** Keys per `getLedgerEntries` call; the RPC caps the request size. */
const READ_BATCH = 100;

/** A valid-but-unfunded source is enough to simulate: simulation needs no balance. */
const SIMULATION_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

const POLL_ATTEMPTS = 30;

export const USAGE = `Usage:
  node scripts/keepalive-contract.mjs --instance-only
  node scripts/keepalive-contract.mjs <handle1> [handle2] ...
  node scripts/keepalive-contract.mjs --handles-from <site origin>
  node scripts/keepalive-contract.mjs --contract attestation-registry [--hashes-from <site origin> | --hashes-file <path> | --instance-only]

Extends the registry instance and each stored entry's TTL with a real
ExtendFootprintTTL transaction when KEEPALIVE_SECRET is set; otherwise reports
each entry's remaining ledgers without submitting anything.

Options:
  --contract <name>        Contract to sweep: identity-registry (default) or
                           attestation-registry.
  --handles-from <origin>  (identity-registry) Sweep every handle GET <origin>/api/v1/profiles lists.
                           Takes no handles and not --instance-only.
  --hashes-from <origin>   (attestation-registry) Page GET <origin>/api/v1/verifiers/{handle}/attestations
                           for every registered verifier to collect wasm hashes.
  --hashes-file <path>     (attestation-registry) Read one 64-hex wasm hash per line.
  --min-days <n>           Exit 2 if a live entry has fewer than n days left
                           after the sweep (1 to ${MAX_MIN_DAYS}); extensions then
                           reach n + ${EXTEND_MARGIN_DAYS} days.

Env:
  SOROBAN_RPC_URL                    Soroban RPC endpoint (default: ${DEFAULT_RPC_URL})
  REGISTRY_CONTRACT_ID               Identity Registry contract id (or
  NEXT_PUBLIC_IDENTITY_REGISTRY_ID   NEXT_PUBLIC_IDENTITY_REGISTRY_ID)
  ATTESTATION_REGISTRY_ID            Attestation Registry contract id (for --contract attestation-registry)
  KEEPALIVE_SECRET                   Funded S... key that signs the extension`;

export class UsageError extends Error {}

/**
 * A `DataKey::Owner(handle)` ScVal.
 *
 * `DataKey` in packages/contracts/identity-registry/src/lib.rs is a plain
 * `#[contracttype]` enum, and Soroban keys a tuple variant by *name*, not by
 * position: `ScVec[Symbol("Owner"), String(handle)]`. Numeric U32 variants are
 * the encoding for a `#[repr(u32)]`-style enum and match no stored key, so a
 * wrong guess here reads nothing and extends nothing (see
 * apps/web/e2e/fixtures/contracts.ts, whose OWNER_KEY is this exact shape).
 */
export function ownerKeyScVal(handle) {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol('Owner'),
    nativeToScVal(handle, { type: 'string' }),
  ]);
}

/** A `DataKey::Handle(wallet)` ScVal: `ScVec[Symbol("Handle"), Address(wallet)]`. */
export function handleKeyScVal(wallet) {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Handle'), new Address(wallet).toScVal()]);
}

/** `DataKey::VerifierAt(position)` ScVal: `ScVec[Symbol("VerifierAt"), U32(position)]`. */
export function verifierAtKeyScVal(position) {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol(ATTESTATION_DATA_KEY_VARIANTS.verifierAt),
    xdr.ScVal.scvU32(position),
  ]);
}

/** `DataKey::Verifier(address)` ScVal: `ScVec[Symbol("Verifier"), Address(address)]`. */
export function verifierKeyScVal(address) {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol(ATTESTATION_DATA_KEY_VARIANTS.verifier),
    new Address(address).toScVal(),
  ]);
}

/** `DataKey::VerifierSlot(address)` ScVal: `ScVec[Symbol("VerifierSlot"), Address(address)]`. */
export function verifierSlotKeyScVal(address) {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol(ATTESTATION_DATA_KEY_VARIANTS.verifierSlot),
    new Address(address).toScVal(),
  ]);
}

/** `DataKey::Index(wasmHash)` ScVal: `ScVec[Symbol("Index"), Bytes(32)]`. */
export function attestationIndexKeyScVal(wasmHash) {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol(ATTESTATION_DATA_KEY_VARIANTS.index),
    xdr.ScVal.scvBytes(Buffer.from(wasmHash.toLowerCase(), 'hex')),
  ]);
}

/**
 * `DataKey::Record(wasmHash, verifier, method)` ScVal:
 * `ScVec[Symbol("Record"), Bytes(32), Address(verifier), ScVec[Symbol(method)]]`.
 */
export function attestationRecordKeyScVal(wasmHash, verifier, method) {
  if (!ATTESTATION_METHODS.includes(method)) {
    throw new Error(`Unknown attestation method: ${method}`);
  }
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol(ATTESTATION_DATA_KEY_VARIANTS.record),
    xdr.ScVal.scvBytes(Buffer.from(wasmHash.toLowerCase(), 'hex')),
    new Address(verifier).toScVal(),
    xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(method)]),
  ]);
}

/** A persistent `ContractData` ledger key for `keyScVal` in the registry. */
export function contractDataLedgerKey(contractId, keyScVal) {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Contract(contractId).address().toScAddress(),
      key: keyScVal,
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

/** The registry instance entry — `Admin`, `Count` and the wasm hash. */
export function instanceLedgerKey(contractId) {
  return contractDataLedgerKey(contractId, xdr.ScVal.scvLedgerKeyContractInstance());
}

const HEX64_RE = /^[0-9a-f]{64}$/;

/** Parse the options and the handle list. */
export function parseArgs(argv) {
  const handles = [];
  let contract = 'identity-registry';
  let instanceOnly = false;
  let handlesFrom = null;
  let hashesFrom = null;
  let hashesFile = null;
  let minDays = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[(i += 1)];
      if (next === undefined || next.startsWith('-')) {
        throw new UsageError(`${arg} needs a value.`);
      }
      return next;
    };
    if (arg === '--instance-only') {
      instanceOnly = true;
    } else if (arg === '--help' || arg === '-h') {
      return {
        help: true,
        contract: 'identity-registry',
        handles: [],
        instanceOnly: false,
        handlesFrom: null,
        hashesFrom: null,
        hashesFile: null,
        minDays: null,
      };
    } else if (arg === '--contract') {
      contract = value();
      if (contract !== 'identity-registry' && contract !== 'attestation-registry') {
        throw new UsageError(
          `Unknown --contract "${contract}". Expected identity-registry or attestation-registry.`,
        );
      }
    } else if (arg === '--handles-from') {
      handlesFrom = siteOrigin(value(), '--handles-from');
    } else if (arg === '--hashes-from') {
      hashesFrom = siteOrigin(value(), '--hashes-from');
    } else if (arg === '--hashes-file') {
      hashesFile = value();
    } else if (arg === '--min-days') {
      const text = value();
      minDays = Number(text);
      if (!/^\d+$/.test(text) || minDays < 1 || minDays > MAX_MIN_DAYS) {
        throw new UsageError(`--min-days must be a whole number from 1 to ${MAX_MIN_DAYS}.`);
      }
    } else if (arg.startsWith('-')) {
      throw new UsageError(`Unknown option: ${arg}`);
    } else if (!handles.includes(arg)) {
      handles.push(arg);
    }
  }

  if (contract === 'identity-registry') {
    if (hashesFrom || hashesFile) {
      throw new UsageError('--hashes-from and --hashes-file require --contract attestation-registry.');
    }
    if (handlesFrom && (handles.length > 0 || instanceOnly)) {
      throw new UsageError('--handles-from takes no handles and not --instance-only.');
    }
    if (instanceOnly && handles.length > 0) {
      throw new UsageError('--instance-only takes no handles.');
    }
    if (!instanceOnly && !handlesFrom && handles.length === 0) {
      throw new UsageError('Pass at least one handle, --handles-from, or --instance-only.');
    }
  } else {
    if (handlesFrom || handles.length > 0) {
      throw new UsageError(
        '--contract attestation-registry does not take handles or --handles-from.',
      );
    }
    if (instanceOnly && (hashesFrom || hashesFile)) {
      throw new UsageError('--instance-only cannot be combined with --hashes-from or --hashes-file.');
    }
  }

  return { help: false, contract, handles, instanceOnly, handlesFrom, hashesFrom, hashesFile, minDays };
}

function siteOrigin(value, flag = '--handles-from') {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new UsageError(`${flag} needs a site origin such as https://example.com.`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new UsageError(`${flag} needs an http or https origin.`);
  }
  return url.origin;
}

/** Read one 64-hex wasm hash per line (ignoring blank lines and `#` comments). */
export function readHashesFile(filePath) {
  const seen = new Set();
  const hashes = [];
  for (const rawLine of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim().toLowerCase();
    if (!line || line.startsWith('#')) continue;
    if (!HEX64_RE.test(line)) {
      throw new UsageError(`Invalid 64-hex wasm hash in ${filePath}: "${rawLine.trim()}"`);
    }
    if (!seen.has(line)) {
      seen.add(line);
      hashes.push(line);
    }
  }
  return hashes;
}

/**
 * Collect distinct 64-hex wasm hashes signed by the given verifier handles from
 * `GET <origin>/api/v1/verifiers/{handle}/attestations` (#1222).
 */
export async function fetchAttestationHashes(
  origin,
  handles,
  { fetchImpl = globalThis.fetch } = {},
) {
  const hashes = new Set();
  for (const handle of handles) {
    const seenCursors = new Set();
    let cursor = null;
    for (let page = 0; page < MAX_PROFILE_PAGES; page += 1) {
      const url = new URL(
        `/api/v1/verifiers/${encodeURIComponent(handle)}/attestations`,
        origin,
      );
      url.searchParams.set('limit', String(PROFILES_PAGE_SIZE));
      if (cursor) url.searchParams.set('cursor', cursor);

      const res = await fetchImpl(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (res.status === 404) break;
      if (!res.ok) {
        throw new Error(`GET ${url.origin}${url.pathname} answered ${res.status}`);
      }
      const body = await res.json();
      if (!Array.isArray(body?.data)) {
        throw new Error(`GET ${url.origin}${url.pathname} returned no data list`);
      }
      for (const item of body.data) {
        if (typeof item?.wasmHash === 'string') {
          const h = item.wasmHash.toLowerCase();
          if (HEX64_RE.test(h)) hashes.add(h);
        }
      }
      cursor = body.meta?.nextCursor ?? null;
      if (!cursor) break;
      if (seenCursors.has(cursor)) throw new Error('the verifier attestations list repeated a cursor');
      seenCursors.add(cursor);
    }
  }
  return [...hashes];
}

function decodeMethodName(raw) {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0];
  if (raw && typeof raw === 'object' && typeof raw.tag === 'string') return raw.tag;
  return null;
}

/** Page every registered verifier via simulated `list_verifiers(start, limit)`. */
export async function listAllVerifiers(
  rpcServer,
  contractId,
  passphrase,
  pageSize = ATTESTATION_PAGE_SIZE,
) {
  const contract = new Contract(contractId);
  const all = [];
  let start = 0;

  while (true) {
    const tx = new TransactionBuilder(new Account(SIMULATION_SOURCE, '0'), {
      fee: BASE_FEE,
      networkPassphrase: passphrase,
    })
      .addOperation(
        contract.call(
          'list_verifiers',
          xdr.ScVal.scvU32(start),
          xdr.ScVal.scvU32(pageSize),
        ),
      )
      .setTimeout(30)
      .build();
    const sim = await rpcServer.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw new Error(`list_verifiers(${start}, ${pageSize}) simulation failed: ${sim.error}`);
    }
    if (rpc.Api.isSimulationRestore(sim)) {
      return { verifiers: all, archived: true, restorePreamble: sim.restorePreamble };
    }
    const raw = sim.result?.retval ? scValToNative(sim.result.retval) : [];
    const page = Array.isArray(raw) ? raw : [];
    if (page.length === 0) break;
    for (const item of page) {
      const address = String(item.verifier ?? item.address ?? '');
      const handle = typeof item.handle === 'string' ? item.handle : '';
      if (address) all.push({ address, handle });
    }
    if (page.length < pageSize) break;
    start += page.length;
  }
  return { verifiers: all, archived: false };
}

/** Page every current attestation record for one `wasmHash` via simulated `list(wasm_hash, start, limit)`. */
export async function listAllAttestationsForHash(
  rpcServer,
  contractId,
  passphrase,
  wasmHash,
  pageSize = ATTESTATION_PAGE_SIZE,
) {
  const contract = new Contract(contractId);
  const hashBytes = xdr.ScVal.scvBytes(Buffer.from(wasmHash.toLowerCase(), 'hex'));
  const all = [];
  let start = 0;

  while (true) {
    const tx = new TransactionBuilder(new Account(SIMULATION_SOURCE, '0'), {
      fee: BASE_FEE,
      networkPassphrase: passphrase,
    })
      .addOperation(
        contract.call('list', hashBytes, xdr.ScVal.scvU32(start), xdr.ScVal.scvU32(pageSize)),
      )
      .setTimeout(30)
      .build();
    const sim = await rpcServer.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw new Error(`list(${wasmHash}, ${start}, ${pageSize}) simulation failed: ${sim.error}`);
    }
    if (rpc.Api.isSimulationRestore(sim)) {
      return { records: all, archived: true, restorePreamble: sim.restorePreamble };
    }
    const raw = sim.result?.retval ? scValToNative(sim.result.retval) : [];
    const page = Array.isArray(raw) ? raw : [];
    if (page.length === 0) break;
    for (const item of page) {
      const verifier = String(item.verifier ?? '');
      const method = decodeMethodName(item.attestation?.method ?? item.method);
      if (verifier && method) all.push({ verifier, method });
    }
    if (page.length < pageSize) break;
    start += page.length;
  }
  return { records: all, archived: false };
}

/**
 * Build the exact deduplicated `LedgerKey` targets for `attestation-registry`:
 * instance, each verifier's `VerifierAt(i)` / `Verifier(addr)` / `VerifierSlot(addr)`,
 * and for each hash its `Index(hash)` and each `Record(hash, verifier, method)`.
 */
export function buildAttestationTargets(contractId, { verifiers = [], hashes = [], recordsByHash = {} } = {}) {
  const targets = [];
  const seen = new Set();
  const add = (label, role, key) => {
    const id = keyId(key);
    if (seen.has(id)) return;
    seen.add(id);
    targets.push({ label, role, key });
  };

  add('instance', 'instance', instanceLedgerKey(contractId));

  for (let i = 0; i < verifiers.length; i += 1) {
    const addr = typeof verifiers[i] === 'string' ? verifiers[i] : verifiers[i].address;
    add(`verifierAt:${i}`, 'verifierAt', contractDataLedgerKey(contractId, verifierAtKeyScVal(i)));
    add(`verifier:${addr}`, 'verifier', contractDataLedgerKey(contractId, verifierKeyScVal(addr)));
    add(
      `verifierSlot:${addr}`,
      'verifierSlot',
      contractDataLedgerKey(contractId, verifierSlotKeyScVal(addr)),
    );
  }

  for (const rawHash of hashes) {
    const hash = rawHash.toLowerCase();
    add(`index:${hash}`, 'index', contractDataLedgerKey(contractId, attestationIndexKeyScVal(hash)));
    const recs = recordsByHash[hash] ?? recordsByHash[rawHash] ?? [];
    for (const rec of recs) {
      add(
        `record:${hash}:${rec.verifier}:${rec.method}`,
        'record',
        contractDataLedgerKey(contractId, attestationRecordKeyScVal(hash, rec.verifier, rec.method)),
      );
    }
  }

  return targets;
}

/**
 * Every handle the deployment at `origin` serves, read a page at a time from
 * `GET /api/v1/profiles`. `truncated` is true when the deployment says its list
 * is partial (it can only see the registry's recent events).
 */
export async function fetchHandles(origin, { fetchImpl = globalThis.fetch } = {}) {
  const handles = new Set();
  const seen = new Set();
  let cursor = null;
  let truncated = false;

  for (let page = 0; page < MAX_PROFILE_PAGES; page += 1) {
    const url = new URL('/api/v1/profiles', origin);
    url.searchParams.set('limit', String(PROFILES_PAGE_SIZE));
    if (cursor) url.searchParams.set('cursor', cursor);

    const res = await fetchImpl(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`GET ${url.origin}${url.pathname} answered ${res.status}`);
    const body = await res.json();
    if (!Array.isArray(body?.data)) {
      throw new Error(`GET ${url.origin}${url.pathname} returned no data list`);
    }

    for (const item of body.data) {
      if (typeof item?.handle === 'string') handles.add(item.handle);
    }
    truncated ||= body.meta?.truncated === true;

    cursor = body.meta?.nextCursor ?? null;
    if (!cursor) return { handles: [...handles], truncated };
    if (seen.has(cursor)) throw new Error('the profile list repeated a page cursor');
    seen.add(cursor);
  }
  throw new Error(`the profile list did not end after ${MAX_PROFILE_PAGES} pages`);
}

function keyId(ledgerKey) {
  return ledgerKey.toXDR('base64');
}

function entryWallet(entry) {
  const data = entry?.val?.contractData?.();
  if (!data) return null;
  const val = data.val();
  if (!val || val.switch().name !== 'scvAddress') return null;
  return Address.fromScVal(val).toString();
}

/** A simulation returns a `SorobanDataBuilder`; a stub may hand back SorobanData. */
function sorobanDataOf(value) {
  return typeof value?.build === 'function' ? value.build() : value;
}

function xdrBase64(value) {
  if (!value) return '(none)';
  try {
    return xdr.TransactionResult.fromXDR(value, 'base64').result().switch().name;
  } catch {
    return String(value);
  }
}

/**
 * Sweep (or report on) the registry's storage entries.
 *
 * `server` is injectable so the tests can drive a stub `rpc.Server`; every
 * other dependency (clock, streams) is injectable for the same reason.
 */
export async function runSweep({
  handles = [],
  instanceOnly = false,
  minDays = null,
  contractId,
  rpcUrl = DEFAULT_RPC_URL,
  secret,
  server,
  log = console.log,
  warn = console.warn,
  errorLog = console.error,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  pollAttempts = POLL_ATTEMPTS,
} = {}) {
  if (!contractId) throw new UsageError('The Identity Registry contract id is not set.');

  const extendTo = minDays
    ? Math.max(EXTEND_TO_LEDGERS, (minDays + EXTEND_MARGIN_DAYS) * LEDGERS_PER_DAY)
    : EXTEND_TO_LEDGERS;
  const rpcServer = server ?? new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') });
  const keypair = secret ? Keypair.fromSecret(secret) : null;

  const { passphrase } = await rpcServer.getNetwork();

  const contract = new Contract(contractId);
  const targets = [{ label: 'instance', role: 'instance', key: instanceLedgerKey(contractId) }];
  for (const handle of instanceOnly ? [] : handles) {
    targets.push({
      label: `owner:${handle}`,
      role: 'owner',
      handle,
      key: contractDataLedgerKey(contractId, ownerKeyScVal(handle)),
    });
  }

  log('Signet Identity Registry keep-alive');
  log(`  RPC:      ${rpcUrl}`);
  log(`  Registry: ${contractId}`);
  log(
    `  Mode:     ${keypair ? 'extend (KEEPALIVE_SECRET set)' : 'report (set KEEPALIVE_SECRET to extend)'}`,
  );
  log(
    `  Targets:  ${
      targets.length > 20
        ? `instance and ${targets.length - 1} handle bindings`
        : targets.map((t) => t.label).join(', ')
    }`,
  );
  log('');

  const live = new Map();
  let latestLedger = 0;

  async function readTargets(list) {
    for (let i = 0; i < list.length; i += READ_BATCH) {
      const keys = list.slice(i, i + READ_BATCH).map((t) => t.key);
      const res = await rpcServer.getLedgerEntries(...keys);
      if (!res || !Array.isArray(res.entries)) {
        throw new Error('getLedgerEntries returned no entries array');
      }
      latestLedger = Math.max(latestLedger, Number(res.latestLedger) || 0);
      for (const entry of res.entries) live.set(keyId(entry.key), entry);
    }
  }

  await readTargets(targets);

  // A bound handle owns two entries; the wallet is only known once the Owner
  // entry has been read, so the reverse keys need a second pass.
  const walletTargets = [];
  for (const target of [...targets]) {
    if (target.role !== 'owner') continue;
    const wallet = entryWallet(live.get(keyId(target.key)));
    if (!wallet) continue;
    target.wallet = wallet;
    walletTargets.push({
      label: `handle:${wallet}`,
      role: 'wallet',
      wallet,
      key: contractDataLedgerKey(contractId, handleKeyScVal(wallet)),
    });
  }
  targets.push(...walletTargets);
  if (walletTargets.length > 0) await readTargets(walletTargets);

  if (!latestLedger) {
    latestLedger = Number((await rpcServer.getLatestLedger()).sequence) || 0;
  }

  const reportLive = (prefix) => {
    for (const target of targets) {
      const entry = live.get(keyId(target.key));
      if (!entry) continue;
      const liveUntil = Number(entry.liveUntilLedgerSeq);
      log(
        `${prefix} ${target.label}: ${liveUntil - latestLedger} ledgers remaining (live until ledger ${liveUntil})`,
      );
    }
  };
  reportLive('[LIVE]  ');

  // One simulation per batch: it says which entries are archived, and prices
  // the extension that batch will submit.
  const batches = [];
  for (let i = 0; i < targets.length; i += FOOTPRINT_BATCH) {
    batches.push({ targets: targets.slice(i, i + FOOTPRINT_BATCH) });
  }

  const archivedKeys = new Set();
  for (const batch of batches) {
    batch.simulation = await rpcServer.simulateTransaction(
      buildExtendTransaction({
        passphrase,
        source: new Account(SIMULATION_SOURCE, '0'),
        footprint: batch.targets.map((t) => t.key),
        extendTo,
      }),
    );

    if (rpc.Api.isSimulationError(batch.simulation)) {
      errorLog(`[FAIL]  footprint simulation failed: ${batch.simulation.error}`);
      return { exitCode: 1, live: 0, unbound: 0, archived: targets.length };
    }

    if (rpc.Api.isSimulationRestore(batch.simulation)) {
      const footprint = sorobanDataOf(batch.simulation.restorePreamble.transactionData)
        .resources()
        .footprint();
      for (const key of [...footprint.readOnly(), ...footprint.readWrite()]) {
        archivedKeys.add(keyId(key));
      }
    }
  }

  const archived = targets.filter((t) => archivedKeys.has(keyId(t.key)));
  for (const target of archived) {
    warn(
      `[ARCHIVED] ${target.label}: entry is archived and extends nothing until it is restored ` +
        '(see docs/DEPLOYMENT.md §11).',
    );
  }

  // An absent Owner entry is normally an unbound handle, not an archived one.
  // Resolve simulates the read and returns void (Option::None) when unbound.
  const unbound = [];
  for (const target of targets) {
    if (target.role !== 'owner') continue;
    const id = keyId(target.key);
    if (live.has(id) || archivedKeys.has(id)) continue;

    const tx = new TransactionBuilder(new Account(SIMULATION_SOURCE, '0'), {
      fee: BASE_FEE,
      networkPassphrase: passphrase,
    })
      .addOperation(contract.call('resolve', nativeToScVal(target.handle, { type: 'string' })))
      .setTimeout(30)
      .build();
    const resolveSim = await rpcServer.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(resolveSim)) {
      errorLog(`[FAIL]  ${target.handle}: resolve simulation failed: ${resolveSim.error}`);
      return { exitCode: 1, live: 0, unbound: 0, archived: 0 };
    }
    if (rpc.Api.isSimulationRestore(resolveSim)) {
      warn(`[ARCHIVED] ${target.handle}: binding is archived (see docs/DEPLOYMENT.md §11).`);
      if (!archived.includes(target)) archived.push(target);
      continue;
    }
    const retval = resolveSim.result?.retval;
    if (retval && retval.switch().name === 'scvVoid') {
      unbound.push(target.handle);
      log(`[UNBOUND] ${target.handle}: no binding; nothing to extend.`);
    } else {
      warn(`[UNKNOWN] ${target.handle}: entry is missing but resolve did not return void.`);
    }
  }

  if (archived.length > 0) {
    errorLog('');
    errorLog(
      'Archived entries extend nothing. Restore them first: `stellar contract restore` — ' +
        'docs/DEPLOYMENT.md §11.',
    );
    return { exitCode: 1, live: 0, unbound: unbound.length, archived: archived.length };
  }

  // Only entries we actually read exist, so only those can be extended:
  // `ExtendFootprintTTL` on an absent key extends nothing. The simulation above
  // deliberately names every target so an archived one shows up in its restore
  // preamble; the submitted footprint must not.
  const extendable = targets.filter((t) => live.has(keyId(t.key)));

  /** The exit code of a sweep that did not fail: 2 when an entry is under `--min-days`. */
  const thresholdExit = () => {
    if (!minDays) return 0;
    const threshold = minDays * LEDGERS_PER_DAY;
    const short = [];
    for (const target of targets) {
      const entry = live.get(keyId(target.key));
      if (!entry) continue;
      const remaining = Number(entry.liveUntilLedgerSeq) - latestLedger;
      if (remaining < threshold) short.push({ target, remaining });
    }
    if (short.length === 0) return 0;
    errorLog('');
    errorLog(`[LOW]   ${short.length} live entries have fewer than ${minDays} days left:`);
    for (const { target, remaining } of short) {
      errorLog(
        `[LOW]   ${target.label}: ${remaining} ledgers, about ${Math.floor(remaining / LEDGERS_PER_DAY)} days`,
      );
    }
    return 2;
  };

  if (!keypair) {
    log('');
    log(
      `Summary: ${extendable.length} live entries reported, ${unbound.length} unbound, 0 submitted ` +
        '(report mode; nothing was extended).',
    );
    return {
      exitCode: thresholdExit(),
      live: extendable.length,
      unbound: unbound.length,
      archived: 0,
    };
  }

  if (extendable.length === 0) {
    log('');
    log(`Summary: 0 entries to extend, ${unbound.length} unbound, 0 archived (nothing submitted).`);
    return { exitCode: 0, live: 0, unbound: unbound.length, archived: 0 };
  }

  const covered = [];
  let failed = false;
  for (const batch of batches) {
    const entries = batch.targets.filter((t) => live.has(keyId(t.key)));
    if (entries.length === 0) continue;

    // Read again for each batch: the account's sequence number moves with every submission.
    const source = await rpcServer.getAccount(keypair.publicKey());
    const simulated = sorobanDataOf(batch.simulation.transactionData);
    const resources = simulated.resources();
    const sorobanData = new SorobanDataBuilder()
      .setFootprint(
        entries.map((t) => t.key),
        [],
      )
      .setResourceFee(simulated.resourceFee())
      .setResources(resources.instructions(), resources.diskReadBytes(), resources.writeBytes())
      .build();

    const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: passphrase })
      .addOperation(Operation.extendFootprintTtl({ extendTo }))
      .setSorobanData(sorobanData)
      .setTimeout(60)
      .build();
    tx.sign(keypair);

    const sent = await rpcServer.sendTransaction(tx);
    if (!sent || sent.status === 'ERROR' || !sent.hash) {
      errorLog(`[FAIL]  submission rejected: ${xdrBase64(sent?.errorResult)}`);
      failed = true;
      continue;
    }

    log('');
    log(`Submitted ${sent.hash}; waiting for the result…`);

    let result;
    for (let attempt = 0; attempt < pollAttempts; attempt += 1) {
      result = await rpcServer.getTransaction(sent.hash);
      if (result && result.status !== 'NOT_FOUND') break;
      await sleep(1000);
    }

    if (!result || result.status !== 'SUCCESS') {
      errorLog(`[FAIL]  extension transaction did not succeed: ${result?.status ?? 'no result'}`);
      failed = true;
      continue;
    }

    log(`[OK]    ${sent.hash} confirmed.`);

    // Count what the *submitted* footprint holds, not what we attempted: a key
    // that was absent (unbound, or missing but unresolved) is not in it, and
    // reporting it as extended is the false success this script exists to stop.
    const submittedFootprint = new Set(
      [
        ...tx.toEnvelope().v1().tx().ext().sorobanData().resources().footprint().readOnly(),
        ...tx.toEnvelope().v1().tx().ext().sorobanData().resources().footprint().readWrite(),
      ].map((key) => keyId(key)),
    );
    for (const target of entries) {
      if (submittedFootprint.has(keyId(target.key))) {
        covered.push(target);
        log(`[OK]    ${target.label}: in the submitted footprint.`);
      } else {
        warn(`[SKIP]  ${target.label}: live, but not in the submitted footprint.`);
      }
    }
  }

  if (covered.length > 0) {
    live.clear();
    await readTargets(targets);
    reportLive('[LIVE]  ');
  }

  log('');
  log(
    `Summary: ${covered.length} of ${extendable.length} live entries in the submitted footprint ` +
      `(${unbound.length} unbound, 0 archived).`,
  );
  return {
    exitCode: failed || covered.length === 0 ? 1 : thresholdExit(),
    live: covered.length,
    unbound: unbound.length,
    archived: 0,
  };
}

function buildExtendTransaction({ passphrase, source, footprint, extendTo }) {
  return new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: passphrase })
    .addOperation(Operation.extendFootprintTtl({ extendTo }))
    .setSorobanData(new SorobanDataBuilder().setFootprint(footprint, []).build())
    .setTimeout(30)
    .build();
}

/**
 * Sweep (or report on) the Attestation Registry's storage entries (#1231).
 */
export async function runAttestationSweep({
  hashes = [],
  hashesFrom = null,
  instanceOnly = false,
  minDays = null,
  contractId,
  rpcUrl = DEFAULT_RPC_URL,
  secret,
  server,
  fetchImpl = globalThis.fetch,
  footprintBatch = FOOTPRINT_BATCH,
  pageSize = ATTESTATION_PAGE_SIZE,
  log = console.log,
  warn = console.warn,
  errorLog = console.error,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  pollAttempts = POLL_ATTEMPTS,
} = {}) {
  if (!contractId) throw new UsageError('The Attestation Registry contract id is not set.');

  const extendTo = minDays
    ? Math.max(EXTEND_TO_LEDGERS, (minDays + EXTEND_MARGIN_DAYS) * LEDGERS_PER_DAY)
    : EXTEND_TO_LEDGERS;
  const rpcServer = server ?? new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') });
  const keypair = secret ? Keypair.fromSecret(secret) : null;
  const { passphrase } = await rpcServer.getNetwork();

  let verifiers = [];
  const allHashes = new Set(hashes.map((h) => h.toLowerCase()));
  const recordsByHash = {};

  if (!instanceOnly) {
    const listed = await listAllVerifiers(rpcServer, contractId, passphrase, pageSize);
    if (listed.archived) {
      warn(
        '[ARCHIVED] instance: attestation registry entry is archived and extends nothing until restored.',
      );
      return { exitCode: 1, live: 0, unbound: 0, archived: 1 };
    }
    verifiers = listed.verifiers;

    if (hashesFrom) {
      const verifierHandles = [...new Set(verifiers.map((v) => v.handle).filter(Boolean))];
      const fetched = await fetchAttestationHashes(hashesFrom, verifierHandles, { fetchImpl });
      for (const h of fetched) allHashes.add(h);
    }

    for (const hash of allHashes) {
      const listedRecs = await listAllAttestationsForHash(
        rpcServer,
        contractId,
        passphrase,
        hash,
        pageSize,
      );
      if (listedRecs.archived) {
        warn(`[ARCHIVED] index:${hash}: attestation index or record is archived.`);
        return { exitCode: 1, live: 0, unbound: 0, archived: 1 };
      }
      recordsByHash[hash] = listedRecs.records;
    }
  }

  const targets = instanceOnly
    ? buildAttestationTargets(contractId)
    : buildAttestationTargets(contractId, {
        verifiers,
        hashes: [...allHashes],
        recordsByHash,
      });

  log('Signet Attestation Registry keep-alive');
  log(`  RPC:      ${rpcUrl}`);
  log(`  Registry: ${contractId}`);
  log(
    `  Mode:     ${keypair ? 'extend (KEEPALIVE_SECRET set)' : 'report (set KEEPALIVE_SECRET to extend)'}`,
  );
  log(
    `  Targets:  ${targets.length} entries (${verifiers.length} verifiers, ${allHashes.size} hashes)`,
  );
  log('');

  const live = new Map();
  let latestLedger = 0;

  async function readTargets(list) {
    for (let i = 0; i < list.length; i += READ_BATCH) {
      const keys = list.slice(i, i + READ_BATCH).map((t) => t.key);
      const res = await rpcServer.getLedgerEntries(...keys);
      if (!res || !Array.isArray(res.entries)) {
        throw new Error('getLedgerEntries returned no entries array');
      }
      latestLedger = Math.max(latestLedger, Number(res.latestLedger) || 0);
      for (const entry of res.entries) live.set(keyId(entry.key), entry);
    }
  }

  await readTargets(targets);
  if (!latestLedger) {
    latestLedger = Number((await rpcServer.getLatestLedger()).sequence) || 0;
  }

  const reportLive = (prefix) => {
    for (const target of targets) {
      const entry = live.get(keyId(target.key));
      if (!entry) continue;
      const liveUntil = Number(entry.liveUntilLedgerSeq);
      log(
        `${prefix} ${target.label}: ${liveUntil - latestLedger} ledgers remaining (live until ledger ${liveUntil})`,
      );
    }
  };
  reportLive('[LIVE]  ');

  const batches = [];
  for (let i = 0; i < targets.length; i += footprintBatch) {
    batches.push({ targets: targets.slice(i, i + footprintBatch) });
  }

  const archivedKeys = new Set();
  for (const batch of batches) {
    batch.simulation = await rpcServer.simulateTransaction(
      buildExtendTransaction({
        passphrase,
        source: new Account(SIMULATION_SOURCE, '0'),
        footprint: batch.targets.map((t) => t.key),
        extendTo,
      }),
    );

    if (rpc.Api.isSimulationError(batch.simulation)) {
      errorLog(`[FAIL]  footprint simulation failed: ${batch.simulation.error}`);
      return { exitCode: 1, live: 0, unbound: 0, archived: targets.length };
    }

    if (rpc.Api.isSimulationRestore(batch.simulation)) {
      const footprint = sorobanDataOf(batch.simulation.restorePreamble.transactionData)
        .resources()
        .footprint();
      for (const key of [...footprint.readOnly(), ...footprint.readWrite()]) {
        archivedKeys.add(keyId(key));
      }
    }
  }

  const archived = targets.filter((t) => archivedKeys.has(keyId(t.key)));
  for (const target of archived) {
    warn(
      `[ARCHIVED] ${target.label}: entry is archived and extends nothing until it is restored ` +
        '(see docs/DEPLOYMENT.md §11).',
    );
  }
  if (archived.length > 0) {
    return { exitCode: 1, live: 0, unbound: 0, archived: archived.length };
  }

  const extendable = targets.filter((t) => live.has(keyId(t.key)));

  const thresholdExit = () => {
    if (!minDays) return 0;
    const threshold = minDays * LEDGERS_PER_DAY;
    const short = [];
    for (const target of targets) {
      const entry = live.get(keyId(target.key));
      if (!entry) continue;
      const remaining = Number(entry.liveUntilLedgerSeq) - latestLedger;
      if (remaining < threshold) short.push({ target, remaining });
    }
    if (short.length === 0) return 0;
    errorLog('');
    errorLog(`[LOW]   ${short.length} live entries have fewer than ${minDays} days left:`);
    for (const { target, remaining } of short) {
      errorLog(
        `[LOW]   ${target.label}: ${remaining} ledgers, about ${Math.floor(remaining / LEDGERS_PER_DAY)} days`,
      );
    }
    return 2;
  };

  if (!keypair) {
    log('');
    log(
      `Summary: ${extendable.length} live entries reported, 0 submitted ` +
        '(report mode; nothing was extended).',
    );
    return { exitCode: thresholdExit(), live: extendable.length, unbound: 0, archived: 0 };
  }

  if (extendable.length === 0) {
    log('');
    log('Summary: 0 entries to extend, 0 archived (nothing submitted).');
    return { exitCode: 0, live: 0, unbound: 0, archived: 0 };
  }

  const covered = [];
  let failed = false;
  for (const batch of batches) {
    const entries = batch.targets.filter((t) => live.has(keyId(t.key)));
    if (entries.length === 0) continue;

    const source = await rpcServer.getAccount(keypair.publicKey());
    const simulated = sorobanDataOf(batch.simulation.transactionData);
    const resources = simulated.resources();
    const sorobanData = new SorobanDataBuilder()
      .setFootprint(
        entries.map((t) => t.key),
        [],
      )
      .setResourceFee(simulated.resourceFee())
      .setResources(resources.instructions(), resources.diskReadBytes(), resources.writeBytes())
      .build();

    const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: passphrase })
      .addOperation(Operation.extendFootprintTtl({ extendTo }))
      .setSorobanData(sorobanData)
      .setTimeout(60)
      .build();
    tx.sign(keypair);

    const sent = await rpcServer.sendTransaction(tx);
    if (!sent || sent.status === 'ERROR' || !sent.hash) {
      errorLog(`[FAIL]  submission rejected: ${xdrBase64(sent?.errorResult)}`);
      failed = true;
      continue;
    }

    log('');
    log(`Submitted ${sent.hash}; waiting for the result…`);

    let result;
    for (let attempt = 0; attempt < pollAttempts; attempt += 1) {
      result = await rpcServer.getTransaction(sent.hash);
      if (result && result.status !== 'NOT_FOUND') break;
      await sleep(1000);
    }

    if (!result || result.status !== 'SUCCESS') {
      errorLog(`[FAIL]  extension transaction did not succeed: ${result?.status ?? 'no result'}`);
      failed = true;
      continue;
    }

    log(`[OK]    ${sent.hash} confirmed.`);
    for (const target of entries) {
      covered.push(target);
      log(`[OK]    ${target.label}: in the submitted footprint.`);
    }
  }

  if (covered.length > 0) {
    live.clear();
    await readTargets(targets);
    reportLive('[LIVE]  ');
  }

  log('');
  log(
    `Summary: ${covered.length} of ${extendable.length} live entries in the submitted footprint (0 archived).`,
  );
  return {
    exitCode: failed || covered.length === 0 ? 1 : thresholdExit(),
    live: covered.length,
    unbound: 0,
    archived: 0,
  };
}

/** CLI entry point; returns the process exit code. */
export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  server,
  log = console.log,
  warn = console.warn,
  errorLog = console.error,
  sleep,
  fetchImpl,
  footprintBatch,
} = {}) {
  try {
    const {
      help,
      contract,
      handles,
      instanceOnly,
      handlesFrom,
      hashesFrom,
      hashesFile,
      minDays,
    } = parseArgs(argv);
    if (help) {
      log(USAGE);
      return 0;
    }

    const rpcUrl =
      env.SOROBAN_RPC_URL?.trim() || env.NEXT_PUBLIC_SOROBAN_RPC_URL?.trim() || DEFAULT_RPC_URL;
    const secret = env.KEEPALIVE_SECRET?.trim() || undefined;

    if (contract === 'attestation-registry') {
      const contractId =
        env.ATTESTATION_REGISTRY_ID?.trim() || env.NEXT_PUBLIC_ATTESTATION_REGISTRY_ID?.trim();
      if (!contractId) {
        errorLog('Error: the Attestation Registry contract id is not set.');
        errorLog(
          'Set ATTESTATION_REGISTRY_ID (or NEXT_PUBLIC_ATTESTATION_REGISTRY_ID) to the deployed contract.',
        );
        errorLog('');
        errorLog(USAGE);
        return 1;
      }

      const fileHashes = hashesFile ? readHashesFile(hashesFile) : [];
      const summary = await runAttestationSweep({
        hashes: fileHashes,
        hashesFrom,
        instanceOnly,
        minDays,
        contractId,
        rpcUrl,
        secret,
        server,
        fetchImpl,
        ...(footprintBatch !== undefined ? { footprintBatch } : {}),
        log,
        warn,
        errorLog,
        sleep,
      });
      return summary.exitCode;
    }

    const contractId =
      env.REGISTRY_CONTRACT_ID?.trim() || env.NEXT_PUBLIC_IDENTITY_REGISTRY_ID?.trim();
    if (!contractId) {
      errorLog('Error: the Identity Registry contract id is not set.');
      errorLog(
        'Set REGISTRY_CONTRACT_ID (or NEXT_PUBLIC_IDENTITY_REGISTRY_ID) to the deployed registry; ' +
          'there is no default.',
      );
      errorLog('');
      errorLog(USAGE);
      return 1;
    }

    let swept = handles;
    if (handlesFrom) {
      const listed = await fetchHandles(handlesFrom, { fetchImpl });
      swept = listed.handles;
      log(`Handles from ${handlesFrom}: ${swept.length}`);
      if (listed.truncated) {
        warn(
          '[PARTIAL] The deployment says its handle list is truncated: handles claimed outside ' +
            "the registry's recent event window are not listed, so this run does not cover them.",
        );
      }
    }

    const summary = await runSweep({
      handles: swept,
      instanceOnly,
      minDays,
      contractId,
      rpcUrl,
      secret,
      server,
      log,
      warn,
      errorLog,
      sleep,
    });
    return summary.exitCode;
  } catch (err) {
    if (err instanceof UsageError) {
      errorLog(`Error: ${err.message}`);
      errorLog('');
      errorLog(USAGE);
      return 1;
    }
    errorLog(`[FAIL]  ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().then((code) => {
    process.exitCode = code;
  });
}
