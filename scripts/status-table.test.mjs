import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

import {
  END_MARKER,
  START_MARKER,
  formatAge,
  loadConfig,
  main,
  parseBlock,
  stateOf,
} from './status-table.mjs';

const { Contract, xdr } = createRequire(new URL('../apps/web/package.json', import.meta.url))(
  '@stellar/stellar-sdk',
);

const CONTRACT_ID = 'CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN';
const WASM_HASH = '936996c74b7d383c56ec174857b15927cdd29478c6909da332b4dec8b67335fe';
const ATTESTATION_ID = 'CBF7RWSX5XVITJBT4LBUH6JD5DNLLOPI77CEXMMDNTYNGHMBM22IXH4U';
const ATTESTATION_WASM_HASH = '5f02b86fe5c8c412ac4709f2d3c8183e93b5a82bfced37f0895da15499fe167b';
const SITE = 'https://signet-web-pearl.vercel.app';
const NOW = Date.parse('2026-12-23T14:05:09Z');

/** A contract's instance entry, as getLedgerEntries returns it. */
function instanceEntry(wasmHash, liveUntilLedgerSeq, contractId = CONTRACT_ID) {
  const instance = new xdr.ScContractInstance({
    executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(wasmHash, 'hex')),
    storage: null,
  });
  const data = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: new xdr.ExtensionPoint(0),
      contract: new Contract(contractId).address().toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
      val: xdr.ScVal.scvContractInstance(instance),
    }),
  );
  return { xdr: data.toXDR('base64'), liveUntilLedgerSeq };
}

const json = (status, body) => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const HEALTHY = {
  rpc: { entries: [instanceEntry(WASM_HASH, 2_000_000)], latestLedger: 1_000_000 },
  site: 200,
  health: {
    status: 'ok',
    checks: { db: 'up', registry: 'up', nonceStore: 'up', rateLimitStore: 'up', pairing: 'up' },
    indexer: { status: 'up', lastTickAt: '2026-12-23T14:03:09.000Z', lagSeconds: 120 },
  },
  npm: {},
};

const ATTESTATION_KEY = new Contract(ATTESTATION_ID).getFootprint().toXDR('base64');
const ATTESTATION_RPC = {
  entries: [instanceEntry(ATTESTATION_WASM_HASH, 2_000_000, ATTESTATION_ID)],
  latestLedger: 1_000_000,
};

/** A fetch that answers for the RPC, the site, its health route and npm. */
function stubFetch(world, calls = []) {
  return async (url, init) => {
    calls.push(url);
    if (url.startsWith('https://soroban-')) {
      const { method, params } = JSON.parse(init.body);
      assert.equal(method, 'getLedgerEntries');
      // `world.rpc` describes the identity registry; the other one is always healthy.
      const result = params.keys[0] === ATTESTATION_KEY ? ATTESTATION_RPC : world.rpc;
      return json(200, { jsonrpc: '2.0', id: 1, result });
    }
    if (url === `${SITE}/api/v1/health`) {
      if (world.health instanceof Error) throw world.health;
      return json(200, { data: world.health });
    }
    if (url === SITE) return json(world.site, {});
    if (url.startsWith('https://registry.npmjs.org/')) {
      const name = decodeURIComponent(url.slice('https://registry.npmjs.org/'.length));
      const version = world.npm[name];
      return version ? json(200, { 'dist-tags': { latest: version } }) : json(404, {});
    }
    throw new Error(`unexpected fetch ${url}`);
  };
}

async function run(argv, world, now = NOW) {
  const out = [];
  const err = [];
  const code = await main(argv, {
    fetchImpl: stubFetch(world),
    now,
    log: (s) => out.push(s),
    errorLog: (s) => err.push(s),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function tempFile(content) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'status-table-')), 'README.md');
  fs.writeFileSync(file, content);
  return file;
}

const EXPECTED_HEALTHY = `${START_MARKER}
| Component | Network / host | State |
|-----------|----------------|-------|
| **Identity Registry** contract | Stellar **testnet** | Deployed — \`${CONTRACT_ID}\`, instance live, wasm matches the docs |
| **Identity Registry** contract | Stellar **mainnet** | Not deployed |
| **Attestation Registry** contract | Stellar **testnet** | Deployed — \`${ATTESTATION_ID}\`, instance live, wasm matches the docs |
| **Web app** (\`apps/web\`) | Vercel | Serving ${SITE} |
| **Indexer** (\`apps/indexer\`) | GHCR image, opt-in [\`deploy.yml\`](.github/workflows/deploy.yml) | Running, last indexed 2 minutes ago |
| **PostgreSQL** (\`packages/db\`) | Hosted | Hosted, and the web app can reach it |
| **CLI** (\`signet\`, \`cli/\`) | npm | Not published to npm yet |
| **SDK** (\`@signet/sdk\`, \`packages/sdk\`) | npm | Not published to npm yet |

Checked 2026-12-23 14:05 UTC by \`node scripts/status-table.mjs\`.
${END_MARKER}`;

test('the committed docs/status.json resolves every claim it names', () => {
  const rows = loadConfig();
  assert.equal(rows.length, 8);
  for (const row of rows) assert.ok(row.states.unknown, `${row.component} has an unknown state`);
});

test('a healthy deployment gives the expected table, byte for byte', async () => {
  const { code, out } = await run([], HEALTHY);
  assert.equal(code, 0);
  assert.equal(out, EXPECTED_HEALTHY);
});

test('a stale indexer changes only the indexer row', async () => {
  const stale = {
    ...HEALTHY,
    health: {
      ...HEALTHY.health,
      status: 'degraded',
      indexer: { status: 'down', lastTickAt: '2026-12-23T12:05:09.000Z', lagSeconds: 7200 },
    },
  };
  const healthy = (await run([], HEALTHY)).out.split('\n');
  const { code, out } = await run([], stale);
  assert.equal(code, 0);
  const lines = out.split('\n');
  const changed = lines.flatMap((line, i) => (line === healthy[i] ? [] : [line]));
  assert.deepEqual(changed, [
    '| **Indexer** (`apps/indexer`) | GHCR image, opt-in [`deploy.yml`](.github/workflows/deploy.yml) | Stopped: last indexed 2 hours ago |',
  ]);
});

test('each contract state is read from the instance entry', async () => {
  const cases = [
    [{ entries: [], latestLedger: 10 }, `Not found on testnet: \`${CONTRACT_ID}\``],
    [
      { entries: [instanceEntry(WASM_HASH, 5)], latestLedger: 10 },
      `Deployed — \`${CONTRACT_ID}\`, but its instance entry is archived`,
    ],
    [
      { entries: [instanceEntry('ab'.repeat(32), 50)], latestLedger: 10 },
      `Deployed — \`${CONTRACT_ID}\`, but its wasm is \`${'ab'.repeat(32)}\`, not the one the docs give`,
    ],
  ];
  for (const [rpc, words] of cases) {
    const { out } = await run([], { ...HEALTHY, rpc });
    assert.ok(out.includes(`| Stellar **testnet** | ${words} |`), `${words}\n${out}`);
  }
});

test('an unreachable deployment marks its rows "Not checked" and --check fails', async () => {
  const down = {
    ...HEALTHY,
    health: new TypeError('fetch failed', { cause: { code: 'ETIMEDOUT' } }),
  };
  const { out } = await run([], down);
  assert.ok(out.includes('| Running') === false);
  assert.ok(out.includes('| Not checked: fetch failed (ETIMEDOUT) |'), out);
  const file = tempFile(EXPECTED_HEALTHY);
  const checked = await run(['--check', file], down);
  assert.equal(checked.code, 1);
  assert.match(checked.err, /Indexer.*could not be checked \(fetch failed \(ETIMEDOUT\)\)/);
});

test('--check passes on a matching block, whatever its timestamp and ages', async () => {
  // Written an hour earlier, when the indexer was 7 minutes behind.
  const earlier = {
    ...HEALTHY,
    health: { ...HEALTHY.health, indexer: { ...HEALTHY.health.indexer, lagSeconds: 420 } },
  };
  const block = (await run([], earlier, NOW - 3_600_000)).out;
  assert.ok(block.includes('last indexed 7 minutes ago') && block.includes('13:05 UTC'));
  const file = tempFile(`# Signet\n\n## Status\n\n${block}\n\nMore text.\n`);
  const { code, out } = await run(['--check', file], HEALTHY);
  assert.equal(code, 0);
  assert.match(out, /matches the live checks \(8 rows\)/);
});

test('--check fails on a mismatched block and names the row', async () => {
  const file = tempFile(EXPECTED_HEALTHY);
  const stale = {
    ...HEALTHY,
    health: {
      ...HEALTHY.health,
      indexer: { status: 'down', lastTickAt: '2026-12-23T12:05:09.000Z', lagSeconds: 7200 },
    },
  };
  const { code, err } = await run(['--check', file], stale);
  assert.equal(code, 1);
  assert.match(
    err,
    /\*\*Indexer\*\* \(`apps\/indexer`\).*the block says "running", the live check says "stale"/,
  );
  assert.equal(err.split('\n- ').length - 1, 1, err);
});

test("--check fails on words that are none of the row's states, and on a missing row", async () => {
  const edited = EXPECTED_HEALTHY.replace(
    'Not published to npm yet |\n| **SDK**',
    'Coming soon |\n| **SDK**',
  ).replace(/\| \*\*Attestation Registry\*\*.*\n/, '');
  const { code, err } = await run(['--check', tempFile(edited)], HEALTHY);
  assert.equal(code, 1);
  assert.match(err, /CLI.*not one of this row's states: "Coming soon"/);
  assert.match(err, /Attestation Registry.*missing from the block/);
});

test('--check does nothing on a file with no markers', async () => {
  const calls = [];
  const file = tempFile('# Signet\n\nNo generated table here.\n');
  const out = [];
  const code = await main(['--check', file], {
    fetchImpl: stubFetch(HEALTHY, calls),
    log: (s) => out.push(s),
  });
  assert.equal(code, 0);
  assert.deepEqual(out, [`${file}: no generated block`]);
  assert.deepEqual(calls, [], 'no checks run');
});

test('--check refuses unpaired markers', async () => {
  const file = tempFile(`${START_MARKER}\n| a | b | c |\n`);
  await assert.rejects(run(['--check', file], HEALTHY), /unpaired or out of order/);
});

test('parseBlock and stateOf round-trip every state of every row', () => {
  for (const row of loadConfig()) {
    for (const [state, template] of Object.entries(row.states)) {
      const words = template.replace(/\{(\w+)\}/g, 'x1');
      assert.equal(stateOf(row, words), state, `${row.component}: ${template}`);
    }
  }
  const parsed = parseBlock(EXPECTED_HEALTHY);
  assert.equal(parsed.rows.length, 8);
  assert.equal(parsed.rows[4].words, 'Running, last indexed 2 minutes ago');
});

test('formatAge uses whole units', () => {
  assert.equal(formatAge(1), '1 second');
  assert.equal(formatAge(59), '59 seconds');
  assert.equal(formatAge(120), '2 minutes');
  assert.equal(formatAge(3600), '1 hour');
  assert.equal(formatAge(7200), '2 hours');
  assert.equal(formatAge(172_800), '2 days');
});
