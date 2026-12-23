import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createMemoryDataCache } from '../server/contract-cache.ts';
import { CREATOR_TTL_SECONDS, findCreator, type CreatorDeps } from './creator.ts';

interface Recorded {
  explorer: { contract: string; created: number; creator: string };
  ledger: number;
  operations: { transaction_hash: string; created_at: string }[];
}

/** Recorded from StellarExpert and Horizon testnet on 2026-12-23, trimmed to the fields read. */
const recorded = JSON.parse(
  readFileSync(new URL('./testdata/contract-creator.json', import.meta.url), 'utf8'),
) as { direct: Recorded; factory: Recorded };

const HORIZON = 'https://horizon.example';

/** Answers like the two services, with ledgers that close every six seconds. */
function deps(data: Recorded, over: { operations?: unknown[]; horizonDown?: boolean } = {}) {
  const calls: string[] = [];
  const closedAt = (sequence: number) =>
    new Date((data.explorer.created + (sequence - data.ledger) * 6) * 1000).toISOString();
  const getJson = async (url: string): Promise<unknown> => {
    calls.push(url);
    if (url.startsWith('https://api.stellar.expert/')) return data.explorer;
    if (over.horizonDown) throw new Error('HTTP 503');
    if (url.includes('/operations?')) {
      return { _embedded: { records: over.operations ?? data.operations } };
    }
    const sequence = Number(/\/ledgers\/(\d+)$/.exec(url)?.[1] ?? data.ledger + 5_000);
    const ledger = { sequence, closed_at: closedAt(sequence) };
    return url.includes('/ledgers?') ? { _embedded: { records: [ledger] } } : ledger;
  };
  let now = 0;
  const cache = createMemoryDataCache(() => now);
  return {
    calls,
    advance: (secondsLater: number) => void (now += secondsLater * 1000),
    options: { enabled: true, getJson, horizonUrl: HORIZON, cache } satisfies CreatorDeps,
  };
}

test('a direct deployment', async () => {
  const { direct } = recorded;
  const { options, calls } = deps(direct);
  assert.deepEqual(await findCreator(direct.explorer.contract, 'testnet', options), {
    creator: direct.explorer.creator,
    createdAt: '2026-06-29T13:34:35.000Z',
    createTxHash: direct.operations[0]!.transaction_hash,
    viaContract: null,
    factoryCreated: false,
    source: 'explorer',
  });
  assert.equal(
    calls[0],
    `https://api.stellar.expert/explorer/testnet/contract/${direct.explorer.contract}`,
  );
});

test('a factory deployment, sent in a fee-bump transaction', async () => {
  const { factory } = recorded;
  const result = await findCreator(factory.explorer.contract, 'testnet', deps(factory).options);
  assert.equal(result?.creator, factory.explorer.creator);
  assert.equal(result?.createTxHash, factory.operations[0]!.transaction_hash);
  assert.equal(result?.factoryCreated, true);
  assert.ok(result?.viaContract?.startsWith('CC3YWGZD'));
});

test('a transaction that did not write this contract is not its creation', async () => {
  const { direct, factory } = recorded;
  // Another contract's creation, moved to this one's second.
  const unrelated = { ...factory.operations[0]!, created_at: direct.operations[0]!.created_at };
  const mixed = deps(direct, { operations: [unrelated, ...direct.operations] });
  const found = await findCreator(direct.explorer.contract, 'testnet', mixed.options);
  assert.equal(found?.createTxHash, direct.operations[0]!.transaction_hash);

  const only = deps(direct, { operations: [unrelated] });
  const missing = await findCreator(direct.explorer.contract, 'testnet', only.options);
  assert.equal(missing?.createTxHash, null);
  assert.equal(missing?.factoryCreated, null);
});

test('keeps the explorer answer when the transaction cannot be fetched, and tries again', async () => {
  const { direct } = recorded;
  const { options, calls } = deps(direct, { horizonDown: true });
  const result = await findCreator(direct.explorer.contract, 'testnet', options);
  assert.equal(result?.creator, direct.explorer.creator);
  assert.equal(result?.source, 'explorer');
  assert.equal(result?.createTxHash, null);
  assert.equal(result?.factoryCreated, null);

  const before = calls.length;
  await findCreator(direct.explorer.contract, 'testnet', options);
  assert.ok(calls.length > before, 'an incomplete answer must not be cached');
});

test('a full answer is cached for 24 hours', async () => {
  const { direct } = recorded;
  const { options, calls, advance } = deps(direct);
  await findCreator(direct.explorer.contract, 'testnet', options);
  const first = calls.length;
  advance(CREATOR_TTL_SECONDS - 1);
  await findCreator(direct.explorer.contract, 'testnet', options);
  assert.equal(calls.length, first);
  advance(2);
  await findCreator(direct.explorer.contract, 'testnet', options);
  assert.equal(calls.length, first * 2);
});

test('an explorer that refuses or knows nothing gives null', async () => {
  const { direct } = recorded;
  const refuse = async () => {
    throw new Error('HTTP 402');
  };
  for (const getJson of [refuse, async () => ({}), async () => ({ creator: 1, created: 'x' })]) {
    const options = { ...deps(direct).options, getJson };
    assert.equal(await findCreator(direct.explorer.contract, 'mainnet', options), null);
  }
});

test('makes no request when the lookup is off or the address is not a contract', async () => {
  const { direct } = recorded;
  const { options, calls } = deps(direct);
  const { enabled: _enabled, ...byEnvironment } = options;
  delete process.env.CONTRACT_CREATOR_LOOKUP;
  assert.equal(await findCreator(direct.explorer.contract, 'testnet', byEnvironment), null);
  assert.equal(await findCreator(direct.explorer.creator, 'testnet', options), null);
  assert.deepEqual(calls, []);
});
