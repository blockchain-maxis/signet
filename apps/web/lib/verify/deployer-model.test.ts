import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDeployerModel, type DeployerProvenance } from './deployer-model.ts';

const WALLET = `G${'A'.repeat(49)}WALLET`;
const others = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    address: `C${'B'.repeat(54)}${'ABCDEFGHIJ'[i]}`,
    deployedAt: '2026-03-04T12:00:00.000Z',
  }));

function provenance(over: Partial<DeployerProvenance> = {}): DeployerProvenance {
  return {
    deployer: { address: WALLET, factoryCreated: false },
    builder: { handle: 'ada', walletSource: 'onchain' },
    otherContracts: { items: others(2), truncated: false },
    activity: {
      txCount24h: 3,
      txCountTotal: 1240,
      countedSince: '2026-02-01T12:00:00.000Z',
      totalIsFloor: false,
    },
    ...over,
  };
}

/** Every string a reader can see, without addresses and links. */
function copy(model: ReturnType<typeof buildDeployerModel>): string {
  return [
    model.headline,
    model.handle?.label,
    model.link?.label,
    model.link?.description,
    model.others?.note,
    model.others?.more?.label,
    ...(model.others?.rows.map((row) => row.deployed) ?? []),
    ...model.activity,
  ]
    .filter(Boolean)
    .join(' | ');
}

test('a bound deployer names the handle, the wallet and how they are linked', () => {
  const model = buildDeployerModel(provenance());
  assert.equal(model.kind, 'bound');
  assert.equal(model.headline, 'Deployed by');
  assert.deepEqual(model.handle, { label: '@ada', href: '/p/ada' });
  assert.deepEqual(model.wallet, { address: WALLET, display: 'GAAAAA...WALLET' });
  assert.equal(model.link?.label, 'on-chain');
});

test('a CLI link is never called curated', () => {
  const model = buildDeployerModel(provenance({ builder: { handle: 'ada', walletSource: 'cli' } }));
  assert.equal(model.link?.label, 'CLI-linked');
  assert.doesNotMatch(copy(model), /curated/i);
});

test('an unbound deployer is stated without judgement', () => {
  const model = buildDeployerModel(provenance({ builder: null }));
  assert.equal(model.kind, 'unbound');
  assert.equal(
    model.headline,
    "Deployed by GAAAAA...WALLET. This wallet isn't linked to a Signet handle.",
  );
  assert.equal(model.handle, null);
  assert.equal(model.link, null);
});

test('a factory-created contract names no wallet, even when the payload has one', () => {
  const model = buildDeployerModel(
    provenance({ deployer: { address: WALLET, factoryCreated: true } }),
  );
  assert.equal(model.kind, 'factory');
  assert.equal(
    model.headline,
    "Deployed by another contract. Signet doesn't attribute factory-created contracts.",
  );
  assert.equal(model.wallet, null);
  assert.equal(model.handle, null);
  assert.equal(model.others, null);
});

test('an unknown deployer, or one not yet told apart from a factory, is unknown', () => {
  for (const deployer of [null, { address: WALLET, factoryCreated: null }]) {
    const model = buildDeployerModel(provenance({ deployer }));
    assert.equal(model.kind, 'unknown');
    assert.equal(model.headline, "Signet doesn't know who deployed this contract.");
    assert.equal(model.wallet, null);
  }
});

test('lists up to five other contracts, then "and N more" linking to the profile', () => {
  const five = buildDeployerModel(
    provenance({ otherContracts: { items: others(5), truncated: false } }),
  ).others;
  assert.equal(five?.rows.length, 5);
  assert.equal(five?.more, null);
  assert.equal(five?.rows[0]?.href, `/verify/${others(1)[0]!.address}`);
  assert.equal(five?.rows[0]?.deployed, '4 Mar 2026');

  const six = buildDeployerModel(
    provenance({ otherContracts: { items: others(6), truncated: false } }),
  ).others;
  assert.equal(six?.rows.length, 5);
  assert.deepEqual(six?.more, { label: 'and 1 more', href: '/p/ada' });
});

test('"and N more" is a lower bound for a cut list, and has no link without a profile', () => {
  const model = buildDeployerModel(
    provenance({ builder: null, otherContracts: { items: others(10), truncated: true } }),
  );
  assert.deepEqual(model.others?.more, { label: 'and at least 5 more', href: null });
});

test('an unreadable list never reads as "no other contracts"', () => {
  const list = (items: number, truncated: boolean) =>
    buildDeployerModel(provenance({ otherContracts: { items: others(items), truncated } })).others
      ?.note;
  assert.equal(list(0, true), "Signet can't list this wallet's other contracts right now.");
  assert.equal(list(0, false), 'Signet has indexed no other contracts from this wallet.');
  assert.equal(list(2, true), 'This list may be incomplete.');
  assert.equal(list(2, false), null);
});

test('activity counts carry their window', () => {
  assert.deepEqual(buildDeployerModel(provenance()).activity, [
    '3 transactions in the last 24 hours',
    '1,240 transactions since 1 Feb 2026',
  ]);
});

test('a lower-bound total says "at least"', () => {
  const activity = { txCount24h: 0, txCountTotal: 1, countedSince: null, totalIsFloor: true };
  assert.deepEqual(buildDeployerModel(provenance({ activity })).activity, [
    '0 transactions in the last 24 hours',
    'at least 1 transaction in total',
  ]);
});

test('an unindexed contract says so instead of showing zero', () => {
  const [line, ...rest] = buildDeployerModel(provenance({ activity: null })).activity;
  assert.equal(line, "This contract isn't indexed, so Signet has no activity counts for it.");
  assert.equal(rest.length, 0);
});

test('never says "verified" or "trusted", nor shows a number missing from the payload', () => {
  const cases: Partial<DeployerProvenance>[] = [
    {},
    { builder: { handle: 'ada', walletSource: 'cli' } },
    { builder: { handle: 'ada', walletSource: 'curated' } },
    { builder: { handle: 'ada', walletSource: 'something-new' } },
    { builder: null },
    { deployer: null },
    { deployer: { address: WALLET, factoryCreated: true } },
    { otherContracts: { items: others(8), truncated: false } },
    { activity: null },
  ];
  // 3 and 1,240 are counts, 24 is the window, and the rest are parts of the two dates.
  // 3 is also what is left of eight contracts after five are listed.
  const allowed = new Set(['3', '1,240', '24', '1', '4', '2026']);
  for (const over of cases) {
    const text = copy(buildDeployerModel(provenance(over)));
    assert.doesNotMatch(text, /verified|trusted/i);
    for (const n of text.match(/\d[\d,]*/g) ?? []) assert.ok(allowed.has(n), `${n} in: ${text}`);
  }
});
