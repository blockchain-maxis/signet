import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SignetClient } from './client.ts';
import { NotFoundError, UnavailableError, ValidationError } from './errors.ts';

const BASE = 'https://signet.dev';
const WALLET = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const CONTRACT = 'CAMYYJCHOQZSTF2KF6WY4UMFXS75VI46NEGKWE6XHWFULYD46BE5EUXZ';
const HASH = 'ab'.repeat(32);

/** A fetch that routes by path+query to a reply, recording every URL asked. */
function routes(table: Record<string, { status?: number; body: unknown }>) {
  const urls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    const u = new URL(String(url));
    urls.push(u.pathname + u.search);
    const reply = table[u.pathname + u.search] ?? {
      status: 404,
      body: { error: { code: 'not_found', message: 'nope' } },
    };
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }) as typeof fetch;
  return { client: new SignetClient({ baseUrl: BASE, fetch: fetchImpl, maxRetries: 0 }), urls };
}

const contract = (i: number) => ({
  address: `C${String.fromCharCode(65 + i).repeat(55)}`,
  deployer: WALLET,
  deployedAt: `2026-10-0${9 - i}T00:00:00.000Z`,
  deployTxHash: '0'.repeat(64),
  network: 'testnet',
  wasmHash: null,
  contractType: 'wasm',
});

const attributed = {
  address: CONTRACT,
  handle: 'alice',
  deployer: WALLET,
  deployedAt: '2026-09-20T12:00:00.000Z',
  network: 'testnet',
  wasmHash: HASH,
  attribution: { method: 'indexer', wallet: WALLET },
};

test('getWallets reads /profiles/{handle}/wallets', async () => {
  const wallets = [{ address: WALLET, isPrimary: true, source: 'onchain' }];
  const { client, urls } = routes({
    '/api/v1/profiles/alice/wallets': { body: { data: wallets, meta: { source: 'db' } } },
  });
  assert.deepEqual(await client.getWallets('alice'), wallets);
  assert.equal(await client.getWallets('ghost'), null);
  assert.deepEqual(urls, ['/api/v1/profiles/alice/wallets', '/api/v1/profiles/ghost/wallets']);
});

test('listContracts passes limit and cursor and returns data and meta', async () => {
  const meta = { nextCursor: 'abc', total: 3, truncated: false, cap: null, source: 'database' };
  const { client, urls } = routes({
    '/api/v1/profiles/alice/contracts?limit=1&cursor=prev': {
      body: { data: [contract(0)], meta },
    },
  });
  const page = await client.listContracts('alice', { limit: 1, cursor: 'prev' });
  assert.deepEqual(page, { data: [contract(0)], meta });
  assert.deepEqual(urls, ['/api/v1/profiles/alice/contracts?limit=1&cursor=prev']);
});

test('getContract is the contract when attributed, null on the 404', async () => {
  const { client, urls } = routes({
    [`/api/v1/profiles/alice/contracts/${CONTRACT}`]: { body: { data: attributed } },
  });
  assert.deepEqual(await client.getContract('alice', CONTRACT), attributed);
  assert.equal(await client.getContract('bob', CONTRACT), null);
  assert.equal(urls[1], `/api/v1/profiles/bob/contracts/${CONTRACT}`);
});

test('verifyDeployment answers verified with the attribution, or not', async () => {
  const { client } = routes({
    [`/api/v1/profiles/alice/contracts/${CONTRACT}`]: { body: { data: attributed } },
  });
  assert.deepEqual(await client.verifyDeployment('alice', CONTRACT), {
    verified: true,
    attribution: { method: 'indexer', wallet: WALLET },
  });
  assert.deepEqual(await client.verifyDeployment('bob', CONTRACT), { verified: false });
});

test('verifyDeployment throws when the deployment could not check', async () => {
  const { client } = routes({
    [`/api/v1/profiles/alice/contracts/${CONTRACT}`]: {
      status: 503,
      body: { error: { code: 'unavailable', message: 'Contract attribution is unavailable.' } },
    },
  });
  await assert.rejects(client.verifyDeployment('alice', CONTRACT), UnavailableError);
});

test('getContractSpec and getSpecByHash read the spec routes, null on 404', async () => {
  const spec = { schemaVersion: 1, functions: [] };
  const { client, urls } = routes({
    [`/api/v1/contracts/${CONTRACT}/spec`]: {
      body: {
        data: {
          address: CONTRACT,
          network: 'testnet',
          wasmHash: HASH,
          spec,
          specSource: 'embedded',
        },
      },
    },
    [`/api/v1/specs/${HASH}`]: {
      body: { data: { network: 'testnet', wasmHash: HASH, spec, specSource: 'embedded' } },
    },
  });
  assert.equal((await client.getContractSpec(CONTRACT))?.wasmHash, HASH);
  assert.deepEqual((await client.getSpecByHash(HASH))?.spec, spec);
  assert.equal(await client.getSpecByHash('cd'.repeat(32)), null);
  assert.deepEqual(urls.slice(0, 2), [
    `/api/v1/contracts/${CONTRACT}/spec`,
    `/api/v1/specs/${HASH}`,
  ]);
});

test('listOperations reads /profiles/{handle}/operations', async () => {
  const meta = { nextCursor: null, total: 1, truncated: false, cap: null, source: 'database' };
  const op = { id: 'op-1', type: 'invoke_host_function' };
  const { client, urls } = routes({
    '/api/v1/profiles/alice/operations?limit=5': { body: { data: [op], meta } },
  });
  assert.deepEqual(await client.listOperations('alice', { limit: 5 }), { data: [op], meta });
  assert.deepEqual(urls, ['/api/v1/profiles/alice/operations?limit=5']);
});

test('lookupAddress returns the whole lookup', async () => {
  const data = {
    address: WALLET,
    handle: 'alice',
    source: 'cli',
    isPrimary: false,
    network: 'testnet',
  };
  const { client } = routes({
    [`/api/v1/lookup/${WALLET}`]: { body: { data, meta: { source: 'database' } } },
  });
  assert.deepEqual(await client.lookupAddress(WALLET), data);
});

test('getRegistryStats and getHealth return their data', async () => {
  const stats = { boundHandles: 4, indexedContracts: 9, indexedWallets: 5, network: 'testnet' };
  const health = { status: 'ok', apiVersion: '1' };
  const { client, urls } = routes({
    '/api/v1/registry/stats': { body: { data: stats } },
    '/api/v1/health': { body: { data: health } },
  });
  assert.deepEqual(await client.getRegistryStats(), stats);
  assert.deepEqual(await client.getHealth(), health);
  assert.deepEqual(urls, ['/api/v1/registry/stats', '/api/v1/health']);
});

// ── Iteration ───────────────────────────────────────────────────────────────

const page = (items: number[], nextCursor: string | null, truncated = false) => ({
  body: {
    data: items.map(contract),
    meta: {
      nextCursor,
      total: truncated ? null : 5,
      truncated,
      cap: truncated ? 3 : null,
      source: 'database',
    },
  },
});

test('iterateContracts follows nextCursor across three pages', async () => {
  const { client, urls } = routes({
    '/api/v1/profiles/alice/contracts?limit=2': page([0, 1], 'p2'),
    '/api/v1/profiles/alice/contracts?limit=2&cursor=p2': page([2, 3], 'p3'),
    '/api/v1/profiles/alice/contracts?limit=2&cursor=p3': page([4], null),
  });
  const it = client.iterateContracts('alice', { pageSize: 2 });
  const seen: string[] = [];
  for await (const c of it) seen.push(c.address);
  assert.deepEqual(
    seen,
    [0, 1, 2, 3, 4].map((i) => contract(i).address),
  );
  assert.equal(it.truncated, false);
  assert.equal(urls.length, 3);
});

test('a truncated stream ends early and says so', async () => {
  const { client } = routes({
    '/api/v1/profiles/alice/operations': {
      body: {
        data: [{ id: 'a' }, { id: 'b' }],
        meta: { nextCursor: 'more', total: null, truncated: true, cap: 3, source: 'horizon' },
      },
    },
    '/api/v1/profiles/alice/operations?cursor=more': {
      body: {
        data: [{ id: 'c' }],
        meta: { nextCursor: null, total: null, truncated: true, cap: 3, source: 'horizon' },
      },
    },
  });
  const it = client.iterateOperations('alice');
  assert.equal(it.truncated, null, 'unknown until the iteration is done');
  const ids: string[] = [];
  let result = await it.next();
  while (!result.done) {
    ids.push(result.value.id);
    result = await it.next();
  }
  assert.deepEqual(ids, ['a', 'b', 'c']);
  assert.deepEqual(result.value, { truncated: true });
  assert.equal(it.truncated, true);
});

test('listVerifierAttestations and iterateVerifierAttestations read a verifier\'s record', async () => {
  const verifier = { address: WALLET, handle: 'alice', registeredLedger: 7, suspended: true };
  const body = (ledgers: number[], nextCursor: string | null) => ({
    body: { data: ledgers.map((ledger) => ({ ledger })), meta: { nextCursor, verifier } },
  });
  const { client, urls } = routes({
    '/api/v1/verifiers/alice/attestations?limit=2': body([9, 8], 'more'),
    '/api/v1/verifiers/alice/attestations?limit=2&cursor=more': body([7], null),
  });

  const first = await client.listVerifierAttestations('alice', { limit: 2 });
  assert.deepEqual(first.meta, { nextCursor: 'more', verifier });

  const ledgers: number[] = [];
  const it = client.iterateVerifierAttestations('alice', { pageSize: 2 });
  for await (const attestation of it) ledgers.push(attestation.ledger);
  assert.deepEqual(ledgers, [9, 8, 7]);
  assert.equal(it.truncated, false);
  assert.equal(urls.length, 3);
});

test('an empty list iterates nothing, not truncated', async () => {
  const { client } = routes({ '/api/v1/profiles/alice/contracts': page([], null) });
  const it = client.iterateContracts('alice');
  let n = 0;
  for await (const _ of it) n++;
  assert.equal(n, 0);
  assert.equal(it.truncated, false);
});

// ─── The handle directory (#969) ────────────────────────────────────────────

const listed = (handle: string) => ({ handle, primaryWallet: WALLET, joinedAt: null });
const directoryPage = (
  handles: string[],
  nextCursor: string | null,
  source: 'database' | 'chain' | 'none' = 'database',
) => ({
  body: {
    data: handles.map(listed),
    meta: {
      nextCursor,
      total: source === 'database' ? 5 : null,
      truncated: source !== 'database',
      source,
    },
  },
});

test('listProfiles passes limit and cursor and returns data and meta', async () => {
  const meta = { nextCursor: 'abc', total: 3, truncated: false, source: 'database' };
  const { client, urls } = routes({
    '/api/v1/profiles?limit=1&cursor=prev': { body: { data: [listed('bob')], meta } },
  });
  const page = await client.listProfiles({ limit: 1, cursor: 'prev' });
  assert.deepEqual(page, { data: [listed('bob')], meta });
  assert.deepEqual(urls, ['/api/v1/profiles?limit=1&cursor=prev']);
});

test('iterateProfiles follows nextCursor across three pages', async () => {
  const { client, urls } = routes({
    '/api/v1/profiles?limit=2': directoryPage(['alice', 'bob'], 'p2'),
    '/api/v1/profiles?limit=2&cursor=p2': directoryPage(['carol', 'dave'], 'p3'),
    '/api/v1/profiles?limit=2&cursor=p3': directoryPage(['erin'], null),
  });
  const it = client.iterateProfiles({ pageSize: 2 });
  const seen: string[] = [];
  for await (const p of it) seen.push(p.handle);
  assert.deepEqual(seen, ['alice', 'bob', 'carol', 'dave', 'erin']);
  assert.equal(it.truncated, false);
  assert.deepEqual(urls, [
    '/api/v1/profiles?limit=2',
    '/api/v1/profiles?limit=2&cursor=p2',
    '/api/v1/profiles?limit=2&cursor=p3',
  ]);
});

test('iterateProfiles says so when the directory came from the chain', async () => {
  const { client } = routes({
    '/api/v1/profiles': directoryPage(['alice', 'bob'], null, 'chain'),
  });
  const it = client.iterateProfiles();
  const seen: string[] = [];
  for await (const p of it) seen.push(p.handle);
  assert.deepEqual(seen, ['alice', 'bob']);
  assert.equal(it.truncated, true);
});

test('listHandles walks the v1 directory and never asks tRPC', async () => {
  const { client, urls } = routes({
    '/api/v1/profiles?limit=100': directoryPage(['alice', 'bob'], 'p2'),
    '/api/v1/profiles?limit=100&cursor=p2': directoryPage(['carol'], null),
  });
  assert.deepEqual(await client.listHandles(), ['alice', 'bob', 'carol']);
  assert.deepEqual(urls, ['/api/v1/profiles?limit=100', '/api/v1/profiles?limit=100&cursor=p2']);
  assert.ok(
    urls.every((url) => !url.startsWith('/api/trpc/')),
    'no request goes to the internal tRPC route',
  );
});

test('listHandles is empty when the deployment can list nothing', async () => {
  const { client } = routes({ '/api/v1/profiles?limit=100': directoryPage([], null, 'none') });
  assert.deepEqual(await client.listHandles(), []);
});

// ─── Contract invocations and versions (#970) ────────────────────────────────

const invocation = (i: number) => ({
  txHash: '0'.repeat(64),
  ledger: 1000 + i,
  createdAt: `2026-10-0${i}T00:00:00.000Z`,
  sourceAccount: WALLET,
  function: 'swap',
  successful: true,
});

const wasmVersion = (hash: string, ledger: number) => ({
  wasmHash: hash,
  observedAt: '2026-10-01T00:00:00.000Z',
  observedLedger: ledger,
});

test('listContractInvocations passes limit, cursor, mine and returns data and meta', async () => {
  const meta = {
    nextCursor: 'c2',
    total: 10,
    source: 'database' as const,
    countedSince: '2026-01-01T00:00:00.000Z',
    totalIsFloor: true,
  };
  const { client, urls } = routes({
    [`/api/v1/profiles/alice/contracts/${CONTRACT}/invocations?limit=1&cursor=prev&mine=true`]: {
      body: { data: [invocation(1)], meta },
    },
  });
  const page = await client.listContractInvocations('alice', CONTRACT, {
    limit: 1,
    cursor: 'prev',
    mine: true,
  });
  assert.deepEqual(page, { data: [invocation(1)], meta });
  assert.deepEqual(urls, [
    `/api/v1/profiles/alice/contracts/${CONTRACT}/invocations?limit=1&cursor=prev&mine=true`,
  ]);
});

test('iterateContractInvocations follows nextCursor across pages', async () => {
  const { client, urls } = routes({
    [`/api/v1/profiles/alice/contracts/${CONTRACT}/invocations?limit=2&mine=true`]: {
      body: {
        data: [invocation(1), invocation(2)],
        meta: { nextCursor: 'p2', total: 3, source: 'database', countedSince: null, totalIsFloor: false },
      },
    },
    [`/api/v1/profiles/alice/contracts/${CONTRACT}/invocations?limit=2&cursor=p2&mine=true`]: {
      body: {
        data: [invocation(3)],
        meta: { nextCursor: null, total: 3, source: 'database', countedSince: null, totalIsFloor: false },
      },
    },
  });
  const it = client.iterateContractInvocations('alice', CONTRACT, { pageSize: 2, mine: true });
  const seen: number[] = [];
  for await (const inv of it) seen.push(inv.ledger);
  assert.deepEqual(seen, [1001, 1002, 1003]);
  assert.equal(it.truncated, false);
  assert.equal(urls.length, 2);
});

test('getContractVersions returns data and meta, or null on 404', async () => {
  const meta = {
    source: 'database' as const,
    detectionStartsAt: '2026-10-01T00:00:00.000Z',
    windowSentence: 'Upgraded 2 times.',
    headerNote: 'Active version',
  };
  const data = [wasmVersion(HASH, 1001)];
  const { client, urls } = routes({
    [`/api/v1/profiles/alice/contracts/${CONTRACT}/versions`]: {
      body: { data, meta },
    },
  });
  assert.deepEqual(await client.getContractVersions('alice', CONTRACT), { data, meta });
  assert.equal(await client.getContractVersions('bob', CONTRACT), null);
  assert.deepEqual(urls, [
    `/api/v1/profiles/alice/contracts/${CONTRACT}/versions`,
    `/api/v1/profiles/bob/contracts/${CONTRACT}/versions`,
  ]);
});


// ─── Provenance, verification and evidence (#1180) ───────────────────────────

const unattested = {
  wasmHash: HASH,
  schemaVersion: '1.0',
  updatedAt: null,
  registry: { contractId: CONTRACT, network: 'testnet' },
  status: 'unverified',
  attestations: [],
  upgradeChecks: [],
  queriedVerifiers: [],
  failedVerifiers: [],
  unverifiedReasons: ['no_attestations'],
};

/** A client whose every request gets this status and body, counting the requests. */
function always(status: number, body: string, maxRetries: number) {
  const calls = { count: 0 };
  const fetchImpl = (async () => {
    calls.count++;
    return new Response(body, { status });
  }) as typeof fetch;
  return { client: new SignetClient({ baseUrl: BASE, fetch: fetchImpl, maxRetries }), calls };
}

const unavailable = JSON.stringify({ error: { code: 'unavailable', message: 'down' } });

test('getProvenance passes the network, and is null on a 404', async () => {
  const provenance = { address: CONTRACT, network: 'mainnet', wasmHash: HASH, builder: null };
  const path = `/api/v1/contracts/${CONTRACT}/provenance`;
  const { client, urls } = routes({
    [path]: { body: { data: provenance } },
    [`${path}?network=mainnet`]: { body: { data: provenance } },
  });
  assert.deepEqual(await client.getProvenance(CONTRACT), provenance);
  assert.deepEqual(await client.getProvenance(CONTRACT, { network: 'mainnet' }), provenance);
  assert.equal(await client.getProvenance(CONTRACT, { network: 'test&net' }), null);
  assert.equal(await client.getProvenance('C/x'), null);
  assert.deepEqual(urls, [
    path,
    `${path}?network=mainnet`,
    `${path}?network=test%26net`,
    '/api/v1/contracts/C%2Fx/provenance',
  ]);
});

test('a 404 page from a deployment without the route is not "no such contract"', async () => {
  const { client } = always(404, '<!DOCTYPE html>', 0);
  await assert.rejects(client.getProvenance(CONTRACT), NotFoundError);
  await assert.rejects(client.getEvidence('alice', [CONTRACT]), NotFoundError);
});

test('getVerification returns an unattested hash as an answer', async () => {
  const { client, urls } = routes({ [`/api/v1/verify/${HASH}`]: { body: { data: unattested } } });
  const verification = await client.getVerification(HASH);
  assert.deepEqual(verification, unattested);
  assert.deepEqual(urls, [`/api/v1/verify/${HASH}`]);
});

test('getVerification on a 503 throws UnavailableError after the retry budget', async () => {
  const { client, calls } = always(503, unavailable, 2);
  await assert.rejects(client.getVerification(HASH), UnavailableError);
  assert.equal(calls.count, 3);
});

test('getProvenance and getEvidence never turn a 503 into an answer', async () => {
  const { client } = always(503, unavailable, 0);
  await assert.rejects(client.getProvenance(CONTRACT), UnavailableError);
  await assert.rejects(client.getEvidence('alice', [CONTRACT]), UnavailableError);
});

test('getEvidence sends the handle and the contracts, and is null for an unbound handle', async () => {
  const ids = [contract(0).address, contract(1).address];
  const evidence = {
    handle: 'alice',
    network: 'testnet',
    generatedAt: '2026-12-25T00:00:00.000Z',
    wallets: [],
    contracts: [],
  };
  const url = (handle: string) => `/api/v1/evidence?handle=${handle}&contracts=${ids.join('%2C')}`;
  const { client, urls } = routes({ [url('alice')]: { body: { data: evidence } } });
  assert.deepEqual(await client.getEvidence('alice', ids), evidence);
  assert.equal(await client.getEvidence('bob', ids), null);
  assert.deepEqual(urls, [url('alice'), url('bob')]);
});

test('getEvidence takes 20 contracts, and rejects 21 before any fetch', async () => {
  const { client, calls } = always(200, JSON.stringify({ data: {} }), 0);
  await assert.rejects(
    client.getEvidence('alice', Array(21).fill(CONTRACT)),
    (err) => err instanceof ValidationError && err.parameter === 'contracts',
  );
  assert.equal(calls.count, 0);
  await client.getEvidence('alice', Array(20).fill(CONTRACT));
  assert.equal(calls.count, 1);
});
