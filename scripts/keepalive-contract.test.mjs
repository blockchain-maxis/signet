import assert from 'node:assert/strict';
import test from 'node:test';

import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  SorobanDataBuilder,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';

import {
  EXTEND_TO_LEDGERS,
  FOOTPRINT_BATCH,
  LEDGERS_PER_DAY,
  fetchHandles,
  handleKeyScVal,
  main,
  ownerKeyScVal,
} from './keepalive-contract.mjs';

const CONTRACT_ID = 'CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN';
const WALLET = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).publicKey();
const LATEST_LEDGER = 1_000_000;
const HASH = 'a'.repeat(64);

// Admission is built here from the raw XDR, independently of the script's own
// helpers, so a key-encoding mistake cannot pass both sides alike: the keys are
// exactly the shape apps/web/e2e/fixtures/contracts.ts builds for OWNER_KEY
// (a `#[contracttype]` tuple variant keys by name, not by variant index).
function ledgerKey(keyScVal) {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Contract(CONTRACT_ID).address().toScAddress(),
      key: keyScVal,
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

const INSTANCE_KEY_SCVAL = xdr.ScVal.scvLedgerKeyContractInstance();
const OWNER_KEY_SCVAL = xdr.ScVal.scvVec([
  xdr.ScVal.scvSymbol('Owner'),
  xdr.ScVal.scvString('alice'),
]);
const HANDLE_KEY_SCVAL = xdr.ScVal.scvVec([
  xdr.ScVal.scvSymbol('Handle'),
  new Address(WALLET).toScVal(),
]);

function entry(keyScVal, val, liveUntilLedgerSeq) {
  return {
    key: ledgerKey(keyScVal),
    val: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: new xdr.ExtensionPoint(0),
        contract: new Contract(CONTRACT_ID).address().toScAddress(),
        key: keyScVal,
        durability: xdr.ContractDataDurability.persistent(),
        val,
      }),
    ),
    lastModifiedLedgerSeq: LATEST_LEDGER - 10,
    liveUntilLedgerSeq,
  };
}

function successSim(keys = []) {
  const transactionData = new SorobanDataBuilder().setFootprint(keys, []).build();
  return { transactionData, latestLedger: LATEST_LEDGER, minResourceFee: '100' };
}

function stubServer({
  entries = [],
  extendSimulation = () => successSim(),
  resolveSimulation = () => successSim(),
  sendResult = { status: 'PENDING', hash: HASH },
  transactionStatus = 'SUCCESS',
} = {}) {
  const byKey = new Map(entries.map((e) => [e.key.toXDR('base64'), e]));
  const calls = { reads: [], simulations: [], submitted: [] };

  return {
    calls,
    async getNetwork() {
      return { passphrase: Networks.TESTNET };
    },
    async getLatestLedger() {
      return { sequence: LATEST_LEDGER };
    },
    async getLedgerEntries(...keys) {
      calls.reads.push(keys);
      return {
        entries: keys.map((key) => byKey.get(key.toXDR('base64'))).filter(Boolean),
        latestLedger: LATEST_LEDGER,
      };
    },
    async simulateTransaction(tx) {
      calls.simulations.push(tx);
      const operation = tx.operations[0];
      return operation.type === 'invokeHostFunction' ? resolveSimulation(tx) : extendSimulation(tx);
    },
    async getAccount(publicKey) {
      return new Account(publicKey, '7');
    },
    async sendTransaction(tx) {
      calls.submitted.push(tx);
      return sendResult;
    },
    async getTransaction() {
      return { status: transactionStatus };
    },
  };
}

function capture() {
  const lines = [];
  const record = (line) => lines.push(String(line));
  return {
    log: record,
    warn: record,
    errorLog: record,
    out: () => lines.join('\n'),
  };
}

function boundEntries() {
  return [
    entry(INSTANCE_KEY_SCVAL, xdr.ScVal.scvVoid(), LATEST_LEDGER + 4000),
    entry(OWNER_KEY_SCVAL, new Address(WALLET).toScVal(), LATEST_LEDGER + 3000),
    entry(HANDLE_KEY_SCVAL, nativeToScVal('alice', { type: 'string' }), LATEST_LEDGER + 2000),
  ];
}

function submittedFootprint(tx) {
  const footprint = tx.toEnvelope().v1().tx().ext().sorobanData().resources().footprint();
  return [...footprint.readOnly(), ...footprint.readWrite()].map((key) => key.toXDR('base64'));
}

test('binding keys use the contracttype symbol encoding', () => {
  // A `#[contracttype]` enum variant is a name, so `DataKey::Owner(handle)` is
  // ScVec[Symbol("Owner"), String(handle)] — never ScVec[U32(1), ...]. A wrong
  // key silently matches no stored entry, which is the bug behind #985.
  assert.equal(ownerKeyScVal('alice').toXDR('base64'), OWNER_KEY_SCVAL.toXDR('base64'));
  assert.equal(handleKeyScVal(WALLET).toXDR('base64'), HANDLE_KEY_SCVAL.toXDR('base64'));
  assert.notEqual(
    ownerKeyScVal('alice').toXDR('base64'),
    xdr.ScVal.scvVec([xdr.ScVal.scvU32(1), xdr.ScVal.scvString('alice')]).toXDR('base64'),
  );

  // The read must name the real keys, or no binding is ever found.
  const server = stubServer({ entries: boundEntries() });
  const output = capture();
  return main({
    argv: ['alice'],
    env: { REGISTRY_CONTRACT_ID: CONTRACT_ID },
    server,
    ...output,
  }).then(() => {
    const asked = new Set(server.calls.reads.flat().map((key) => key.toXDR('base64')));
    assert.ok(asked.has(ledgerKey(OWNER_KEY_SCVAL).toXDR('base64')));
    assert.ok(asked.has(ledgerKey(HANDLE_KEY_SCVAL).toXDR('base64')));
  });
});

test('report mode prints remaining ledgers and submits nothing', async () => {
  const server = stubServer({ entries: boundEntries() });
  const output = capture();

  const code = await main({
    argv: ['alice'],
    env: { REGISTRY_CONTRACT_ID: CONTRACT_ID },
    server,
    ...output,
  });

  assert.equal(code, 0);
  assert.match(output.out(), /instance: 4000 ledgers remaining/);
  assert.match(output.out(), /owner:alice: 3000 ledgers remaining/);
  assert.match(output.out(), new RegExp(`handle:${WALLET}: 2000 ledgers remaining`));
  assert.doesNotMatch(output.out(), /bumped/);
  assert.doesNotMatch(output.out(), /entries extended/);
  assert.equal(server.calls.submitted.length, 0);
});

test('an unbound handle is reported as unbound', async () => {
  const server = stubServer({
    entries: [entry(INSTANCE_KEY_SCVAL, xdr.ScVal.scvVoid(), LATEST_LEDGER + 4000)],
    resolveSimulation: () => ({ ...successSim(), result: { retval: xdr.ScVal.scvVoid() } }),
  });
  const output = capture();

  const code = await main({
    argv: ['alice'],
    env: { REGISTRY_CONTRACT_ID: CONTRACT_ID },
    server,
    ...output,
  });

  assert.equal(code, 0);
  assert.match(output.out(), /\[UNBOUND\] alice/);
  assert.equal(server.calls.submitted.length, 0);
});

test('a missing binding that resolve still answers for is never counted as extended', async () => {
  const signer = Keypair.random();
  const server = stubServer({
    entries: [entry(INSTANCE_KEY_SCVAL, xdr.ScVal.scvVoid(), LATEST_LEDGER + 4000)],
    resolveSimulation: () => ({
      ...successSim(),
      result: { retval: new Address(WALLET).toScVal() },
    }),
  });
  const output = capture();

  const code = await main({
    argv: ['alice'],
    env: { REGISTRY_CONTRACT_ID: CONTRACT_ID, KEEPALIVE_SECRET: signer.secret() },
    server,
    ...output,
    sleep: async () => {},
  });

  assert.equal(code, 0, output.out());
  assert.match(output.out(), /\[UNKNOWN\] alice/);
  assert.equal(server.calls.submitted.length, 1);

  // Only the instance exists, so only it may be extended and claimed.
  assert.deepEqual(submittedFootprint(server.calls.submitted[0]), [
    ledgerKey(INSTANCE_KEY_SCVAL).toXDR('base64'),
  ]);
  assert.match(
    output.out(),
    /Summary: 1 of 1 live entries in the submitted footprint \(0 unbound, 0 archived\)/,
  );
});

test('a restore preamble is reported as archived and exits 1', async () => {
  const server = stubServer({
    entries: [entry(INSTANCE_KEY_SCVAL, xdr.ScVal.scvVoid(), LATEST_LEDGER + 4000)],
    extendSimulation: () => ({
      ...successSim(),
      restorePreamble: {
        transactionData: new SorobanDataBuilder()
          .setFootprint([ledgerKey(INSTANCE_KEY_SCVAL)], [])
          .build(),
        minResourceFee: '100',
      },
    }),
  });
  const output = capture();

  const code = await main({
    argv: ['--instance-only'],
    env: { REGISTRY_CONTRACT_ID: CONTRACT_ID },
    server,
    ...output,
  });

  assert.equal(code, 1);
  assert.match(output.out(), /\[ARCHIVED\] instance/);
  assert.equal(server.calls.submitted.length, 0);
});

test('a missing contract id exits 1 with a usage message', async () => {
  const output = capture();

  const code = await main({ argv: ['alice'], env: {}, ...output });

  assert.equal(code, 1);
  assert.match(output.out(), /contract id is not set/);
  assert.match(output.out(), /Usage:/);
});

test('with a key, the submitted footprint holds the instance and both binding keys', async () => {
  const signer = Keypair.random();
  const server = stubServer({ entries: boundEntries() });
  const output = capture();

  const code = await main({
    argv: ['alice'],
    env: { REGISTRY_CONTRACT_ID: CONTRACT_ID, KEEPALIVE_SECRET: signer.secret() },
    server,
    ...output,
    sleep: async () => {},
  });

  assert.equal(code, 0, output.out());
  assert.equal(server.calls.submitted.length, 1);

  const tx = server.calls.submitted[0];
  assert.equal(tx.operations.length, 1);
  assert.equal(tx.operations[0].type, 'extendFootprintTtl');
  assert.equal(String(tx.source), signer.publicKey());

  assert.deepEqual(
    new Set(submittedFootprint(tx)),
    new Set([
      ledgerKey(INSTANCE_KEY_SCVAL).toXDR('base64'),
      ledgerKey(OWNER_KEY_SCVAL).toXDR('base64'),
      ledgerKey(HANDLE_KEY_SCVAL).toXDR('base64'),
    ]),
  );
  assert.match(
    output.out(),
    /Summary: 3 of 3 live entries in the submitted footprint \(0 unbound, 0 archived\)/,
  );
});

// ── --handles-from, --min-days and batching (#1224) ─────────────────────────

const SITE = 'https://signet.example';
const ENV = { REGISTRY_CONTRACT_ID: CONTRACT_ID };

/** A `fetch` that serves the given `GET /api/v1/profiles` bodies in order and records the URLs. */
function stubFetch(...pages) {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    const page = pages[Math.min(urls.length - 1, pages.length - 1)];
    return new Response(JSON.stringify(page.body ?? page), { status: page.status ?? 200 });
  };
  return { fetchImpl, urls };
}

const profiles = (handles, meta = { nextCursor: null, truncated: false }) => ({
  data: handles.map((handle) => ({ handle, primaryWallet: null, joinedAt: null })),
  meta,
});

const ownerLedgerKey = (handle) =>
  ledgerKey(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Owner'), xdr.ScVal.scvString(handle)]));

function instanceEntry(remaining) {
  return entry(INSTANCE_KEY_SCVAL, xdr.ScVal.scvVoid(), LATEST_LEDGER + remaining);
}

const ownerEntry = (handle, remaining) =>
  entry(
    xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Owner'), xdr.ScVal.scvString(handle)]),
    xdr.ScVal.scvVoid(),
    LATEST_LEDGER + remaining,
  );

async function run(argv, { server, env = ENV, fetchImpl } = {}) {
  const output = capture();
  const code = await main({
    argv,
    env,
    server,
    fetchImpl,
    sleep: async () => {},
    ...output,
  });
  return { code, out: output.out() };
}

test('--handles-from sweeps every handle across two pages of profiles', async () => {
  const { fetchImpl, urls } = stubFetch(
    profiles(['alice', 'bob'], { nextCursor: 'c1', truncated: false }),
    profiles(['carol']),
  );
  const server = stubServer({
    entries: [instanceEntry(4000)],
    resolveSimulation: () => ({ ...successSim(), result: { retval: xdr.ScVal.scvVoid() } }),
  });

  const { code, out } = await run(['--handles-from', `${SITE}/ignored/path`], {
    server,
    fetchImpl,
  });

  assert.equal(code, 0, out);
  assert.deepEqual(urls, [
    `${SITE}/api/v1/profiles?limit=100`,
    `${SITE}/api/v1/profiles?limit=100&cursor=c1`,
  ]);
  const asked = new Set(server.calls.reads.flat().map((key) => key.toXDR('base64')));
  for (const handle of ['alice', 'bob', 'carol']) {
    assert.ok(asked.has(ownerLedgerKey(handle).toXDR('base64')), handle);
  }
  assert.match(out, /Handles from https:\/\/signet\.example: 3/);
  assert.doesNotMatch(out, /PARTIAL/);
});

test('a truncated list is swept, with a warning naming what is missing', async () => {
  const { fetchImpl } = stubFetch(profiles(['alice'], { nextCursor: null, truncated: true }));
  const server = stubServer({ entries: boundEntries() });

  const { code, out } = await run(['--handles-from', SITE], { server, fetchImpl });

  assert.equal(code, 0, out);
  assert.match(out, /\[PARTIAL\].*truncated.*does not cover them/);
  assert.match(out, /owner:alice: 3000 ledgers remaining/);
});

test('a deployment with no handles still gets its instance swept', async () => {
  const { fetchImpl } = stubFetch(profiles([]));
  const server = stubServer({ entries: [instanceEntry(4000)] });

  const { code, out } = await run(['--handles-from', SITE], { server, fetchImpl });

  assert.equal(code, 0, out);
  assert.match(out, /instance: 4000 ledgers remaining/);
});

test('a profile list that cannot be read fails the run and touches nothing', async () => {
  for (const [page, expected] of [
    [{ status: 503, body: { error: { code: 'unavailable' } } }, /answered 503/],
    [{ body: { meta: {} } }, /returned no data list/],
    [profiles(['alice'], { nextCursor: 'same', truncated: false }), /repeated a page cursor/],
  ]) {
    const { fetchImpl } = stubFetch(page);
    const server = stubServer({ entries: boundEntries() });

    const { code, out } = await run(['--handles-from', SITE], { server, fetchImpl });

    assert.equal(code, 1, out);
    assert.match(out, expected);
    assert.equal(server.calls.reads.length, 0);
    assert.equal(server.calls.submitted.length, 0);
  }
});

test('fetchHandles names each handle once', async () => {
  const { fetchImpl } = stubFetch(
    profiles(['alice'], { nextCursor: 'c1' }),
    profiles(['alice', 'bob']),
  );
  assert.deepEqual(await fetchHandles(SITE, { fetchImpl }), {
    handles: ['alice', 'bob'],
    truncated: false,
  });
});

test('--min-days exits 2 under the threshold and 0 at or above it', async () => {
  const threshold = 45 * LEDGERS_PER_DAY;
  for (const [remaining, expected] of [
    [threshold - 1, 2],
    [threshold, 0],
    [threshold + 1, 0],
  ]) {
    const server = stubServer({ entries: [instanceEntry(remaining)] });
    const { code, out } = await run(['--instance-only', '--min-days', '45'], { server });
    assert.equal(code, expected, `${remaining}: ${out}`);
    assert.equal(/\[LOW\]/.test(out), expected === 2);
  }
});

test('--min-days lists exactly the entries that are short', async () => {
  const server = stubServer({
    entries: [instanceEntry(60 * LEDGERS_PER_DAY), ownerEntry('alice', 10 * LEDGERS_PER_DAY)],
  });

  const { code, out } = await run(['alice', '--min-days', '45'], { server });

  assert.equal(code, 2, out);
  assert.match(out, /1 live entries have fewer than 45 days left/);
  assert.match(out, /\[LOW\] +owner:alice: 172800 ledgers, about 10 days/);
  assert.doesNotMatch(out, /\[LOW\] +instance/);
});

test('with a key, --min-days extends far enough to be met and is checked afterwards', async () => {
  const signer = Keypair.random();
  const short = instanceEntry(10 * LEDGERS_PER_DAY);
  const server = stubServer({ entries: [short] });
  server.sendTransaction = async (tx) => {
    server.calls.submitted.push(tx);
    short.liveUntilLedgerSeq = LATEST_LEDGER + tx.operations[0].extendTo;
    return { status: 'PENDING', hash: HASH };
  };

  const { code, out } = await run(['--instance-only', '--min-days', '45'], {
    server,
    env: { ...ENV, KEEPALIVE_SECRET: signer.secret() },
  });

  assert.equal(code, 0, out);
  assert.equal(server.calls.submitted[0].operations[0].extendTo, 75 * LEDGERS_PER_DAY);
  assert.doesNotMatch(out, /\[LOW\]/);
});

test('with a key, an entry still short after the extension exits 2', async () => {
  const signer = Keypair.random();
  const server = stubServer({ entries: [instanceEntry(10 * LEDGERS_PER_DAY)] });

  const { code, out } = await run(['--instance-only', '--min-days', '45'], {
    server,
    env: { ...ENV, KEEPALIVE_SECRET: signer.secret() },
  });

  assert.equal(code, 2, out);
});

test('the extension window is unchanged without --min-days, and for a small one', async () => {
  const signer = Keypair.random();
  for (const argv of [['--instance-only'], ['--instance-only', '--min-days', '1']]) {
    const server = stubServer({ entries: [instanceEntry(EXTEND_TO_LEDGERS)] });
    await run(argv, { server, env: { ...ENV, KEEPALIVE_SECRET: signer.secret() } });
    const expected = argv.length > 1 ? 31 * LEDGERS_PER_DAY : EXTEND_TO_LEDGERS;
    assert.equal(server.calls.submitted[0].operations[0].extendTo, expected, argv.join(' '));
  }
});

test('a failure outranks --min-days', async () => {
  const server = stubServer({
    entries: [instanceEntry(10)],
    extendSimulation: () => ({
      ...successSim(),
      restorePreamble: {
        transactionData: new SorobanDataBuilder()
          .setFootprint([ledgerKey(INSTANCE_KEY_SCVAL)], [])
          .build(),
        minResourceFee: '100',
      },
    }),
  });

  const { code } = await run(['--instance-only', '--min-days', '45'], { server });

  assert.equal(code, 1);
});

test('a rejected or failed submission exits 1 and says why', async () => {
  const signer = Keypair.random();
  const env = { ...ENV, KEEPALIVE_SECRET: signer.secret() };

  const rejected = stubServer({ entries: boundEntries(), sendResult: { status: 'ERROR' } });
  const first = await run(['alice'], { server: rejected, env });
  assert.equal(first.code, 1, first.out);
  assert.match(first.out, /submission rejected/);
  assert.doesNotMatch(first.out, /is not defined/);

  const failed = stubServer({ entries: boundEntries(), transactionStatus: 'FAILED' });
  const second = await run(['alice'], { server: failed, env });
  assert.equal(second.code, 1, second.out);
  assert.match(second.out, /did not succeed: FAILED/);
  assert.doesNotMatch(second.out, /is not defined/);
});

test('many handles are extended in batches that stay under the footprint limit', async () => {
  const signer = Keypair.random();
  const handles = Array.from({ length: 250 }, (_, i) => `user${i}`);
  const entries = [instanceEntry(4000), ...handles.map((h) => ownerEntry(h, 4000))];
  const server = stubServer({ entries });

  const { code, out } = await run(handles, {
    server,
    env: { ...ENV, KEEPALIVE_SECRET: signer.secret() },
  });

  assert.equal(code, 0, out);
  const footprints = server.calls.submitted.map(submittedFootprint);
  assert.equal(footprints.length, 3);
  for (const footprint of footprints) assert.ok(footprint.length <= FOOTPRINT_BATCH);
  const all = footprints.flat();
  assert.equal(all.length, entries.length);
  assert.equal(new Set(all).size, entries.length);
  assert.match(out, /251 of 251 live entries in the submitted footprint/);
});

test('one failed batch exits 1 and the other batches are still sent', async () => {
  const signer = Keypair.random();
  const handles = Array.from({ length: 150 }, (_, i) => `user${i}`);
  const server = stubServer({
    entries: [instanceEntry(4000), ...handles.map((h) => ownerEntry(h, 4000))],
  });
  server.sendTransaction = async (tx) => {
    server.calls.submitted.push(tx);
    return server.calls.submitted.length === 1
      ? { status: 'ERROR' }
      : { status: 'PENDING', hash: HASH };
  };

  const { code, out } = await run(handles, {
    server,
    env: { ...ENV, KEEPALIVE_SECRET: signer.secret() },
  });

  assert.equal(code, 1, out);
  assert.equal(server.calls.submitted.length, 2);
  assert.match(out, /51 of 151 live entries in the submitted footprint/);
});

test('bad option combinations are usage errors', async () => {
  for (const argv of [
    ['--handles-from', SITE, 'alice'],
    ['alice', '--handles-from', SITE],
    ['--handles-from', SITE, '--instance-only'],
    ['--handles-from'],
    ['--handles-from', '--min-days'],
    ['--handles-from', 'not a url'],
    ['--handles-from', 'ftp://signet.example'],
    ['--instance-only', '--min-days'],
    ['--instance-only', '--min-days', '0'],
    ['--instance-only', '--min-days', '-5'],
    ['--instance-only', '--min-days', '4.5'],
    ['--instance-only', '--min-days', 'soon'],
    ['--instance-only', '--min-days', '150'],
  ]) {
    const server = stubServer();
    const { code, out } = await run(argv, { server });
    assert.equal(code, 1, argv.join(' '));
    assert.match(out, /Usage:/, argv.join(' '));
    assert.equal(server.calls.reads.length, 0);
  }
});

test('the largest --min-days still extends within the network maximum of about 180 days', async () => {
  const signer = Keypair.random();
  const server = stubServer({ entries: [instanceEntry(10)] });

  await run(['--instance-only', '--min-days', '149'], {
    server,
    env: { ...ENV, KEEPALIVE_SECRET: signer.secret() },
  });

  // Testnet's max_entry_ttl is 3,110,400 ledgers, and an extension must stay under it.
  const { extendTo } = server.calls.submitted[0].operations[0];
  assert.equal(extendTo, 179 * LEDGERS_PER_DAY);
  assert.ok(extendTo < 3_110_400);
});
