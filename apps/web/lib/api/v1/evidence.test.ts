import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evidenceHandler, getEvidence, type EvidenceDeps } from './evidence.ts';
import { expectMatchesSchema } from './test-utils.ts';

const C1 = 'C' + 'A'.repeat(55);
const C2 = 'C' + 'B'.repeat(55);
const C3 = 'C' + 'C'.repeat(55);

const FORBIDDEN_KEYS = new Set(['score', 'rank', 'approved', 'passed']);

function assertNoForbiddenKeys(value: unknown) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) assertNoForbiddenKeys(item);
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    assert.equal(FORBIDDEN_KEYS.has(k), false, `forbidden key "${k}" found`);
    assertNoForbiddenKeys(v);
  }
}

const baseDeps = (overrides: Partial<EvidenceDeps> = {}): EvidenceDeps => ({
  network: 'testnet',
  now: () => new Date('2026-12-22T12:00:00.000Z'),
  resolveHandle: async () => ({ wallets: [{ address: 'G' + 'A'.repeat(55), source: 'cli' }] }),
  loadContract: async (address) => {
    if (address === C1) {
      return {
        deployedByApplicant: 'yes',
        attribution: { wallet: 'G' + 'A'.repeat(55), method: 'direct' },
        deployer: { address: 'G' + 'A'.repeat(55), factoryCreated: false },
        verification: { status: 'verified' },
        activity: {
          invocations30d: 42,
          distinctCallers30d: 7,
          lastActivity: '2026-12-21T00:00:00.000Z',
          countedSince: '2026-11-01T00:00:00.000Z',
          totalIsFloor: false,
          source: 'db',
        },
      };
    }
    if (address === C2) {
      return {
        deployedByApplicant: 'no',
        attribution: null,
        deployer: { address: 'G' + 'B'.repeat(55), factoryCreated: false },
        verification: { status: 'unverified' },
        activity: {
          invocations30d: null,
          distinctCallers30d: null,
          lastActivity: null,
          countedSince: null,
          totalIsFloor: false,
          source: 'none',
        },
      };
    }
    return {
      deployedByApplicant: 'unknown',
      attribution: null,
      deployer: { address: 'C' + 'F'.repeat(55), factoryCreated: true },
      verification: { status: 'unverified' },
      activity: {
        invocations30d: 5,
        distinctCallers30d: 2,
        lastActivity: '2026-12-20T00:00:00.000Z',
        countedSince: '2026-12-10T00:00:00.000Z',
        totalIsFloor: false,
        source: 'db',
      },
    };
  },
  ...overrides,
});

test('three contracts return facts, flags, and no forbidden keys', async () => {
  const res = await getEvidence('alice', `${C1},${C2},${C3}`, baseDeps());
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.data.contracts.length, 3);
  assert.equal(res.data.contracts[0]!.deployedByApplicant, 'yes');
  assert.equal(res.data.contracts[1]!.deployedByApplicant, 'no');
  assert.ok(res.data.contracts[1]!.flags.includes('not_deployed_by_applicant'));
  assert.ok(res.data.contracts[1]!.flags.includes('not_indexed'));
  assert.ok(res.data.contracts[2]!.flags.includes('factory_created'));
  assert.ok(res.data.contracts[2]!.flags.includes('activity_window_partial'));
  assertNoForbiddenKeys(res.data);
});

test('one failing contract returns unknown while others succeed', async () => {
  const res = await getEvidence(
    'alice',
    `${C1},${C2}`,
    baseDeps({
      loadContract: async (address) => {
        if (address === C2) throw new Error('rpc down');
        return baseDeps().loadContract(address, []);
      },
    }),
  );
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.data.contracts[0]!.deployedByApplicant, 'yes');
  assert.equal(res.data.contracts[1]!.deployedByApplicant, 'unknown');
  assert.ok(res.data.contracts[1]!.flags.includes('creator_unknown'));
});

test('21 contracts returns 400 with max 20', async () => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const ids = Array.from({ length: 21 }, (_, i) => `C${alphabet[i]!.repeat(55)}`);
  const res = await getEvidence('alice', ids.join(','), baseDeps());
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.status, 400);
    assert.equal(res.details?.max, 20);
  }
});

test('duplicate IDs collapse into one entry', async () => {
  const res = await getEvidence('alice', `${C1},${C1},${C2}`, baseDeps());
  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.data.contracts.length, 2);
});

test('unbound handle returns 404', async () => {
  const res = await getEvidence('nobody', C1, baseDeps({ resolveHandle: async () => null }));
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.status, 404);
});

test('evidenceHandler returns v1 envelope with no-store and 400 on bad contract ID', async () => {
  const handle = evidenceHandler(() => baseDeps());

  const okRes = await handle(new Request(`http://localhost/api/v1/evidence?handle=alice&contracts=${C1},${C2}`));
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('cache-control'), 'no-store');
  await expectMatchesSchema(okRes.clone(), 'getEvidence', 200);
  const body = (await okRes.json()) as { data: { handle: string; contracts: unknown[] } };
  assert.equal(body.data.handle, 'alice');
  assert.equal(body.data.contracts.length, 2);
  assertNoForbiddenKeys(body);

  const badRes = await handle(new Request('http://localhost/api/v1/evidence?handle=alice&contracts=NOT_A_CONTRACT'));
  assert.equal(badRes.status, 400);
  const badBody = (await badRes.json()) as { error: { code: string; message: string } };
  assert.equal(badBody.error.code, 'bad_request');
  assert.match(badBody.error.message, /NOT_A_CONTRACT/);
});

test('evidence activity.callers splits applicant vs other traffic and handles funding checks (#1188)', async () => {
  const applicantWallet = 'G' + 'A'.repeat(55);
  const otherFunded = 'G' + 'B'.repeat(55);
  const otherIndependent = 'G' + 'C'.repeat(55);

  const res = await getEvidence(
    'alice',
    `${C1},${C2}`,
    baseDeps({
      getAccountCreator: async (acct) => (acct === otherFunded ? applicantWallet : 'G' + 'Z'.repeat(55)),
      loadContract: async (address) => ({
        deployedByApplicant: 'yes',
        attribution: { wallet: applicantWallet, method: 'indexer' },
        deployer: { address: applicantWallet, factoryCreated: false },
        verification: { status: 'verified' },
        activity: {
          invocations30d: address === C1 ? 2 : 3,
          distinctCallers30d: address === C1 ? 1 : 3,
          lastActivity: '2026-12-21T00:00:00.000Z',
          countedSince: '2026-11-01T00:00:00.000Z',
          totalIsFloor: false,
          source: 'db',
        },
        invocationRows:
          address === C1
            ? [{ sourceAccount: applicantWallet }, { sourceAccount: applicantWallet }]
            : [
                { sourceAccount: applicantWallet },
                { sourceAccount: otherFunded },
                { sourceAccount: otherIndependent },
              ],
      }),
    }),
  );

  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.deepEqual(res.data.contracts[0]!.activity.callers, {
    applicantWallets: { invocations: 2, accounts: 1 },
    others: { invocations: 0, accounts: 0 },
    othersFundedByApplicant: 0,
  });
  assert.deepEqual(res.data.contracts[1]!.activity.callers, {
    applicantWallets: { invocations: 1, accounts: 1 },
    others: { invocations: 2, accounts: 2 },
    othersFundedByApplicant: 1,
  });
  assertNoForbiddenKeys(res.data);

  // Horizon failure returns othersFundedByApplicant: null (never 0).
  const failedFunding = await getEvidence(
    'alice',
    C2,
    baseDeps({
      getAccountCreator: async () => {
        throw new Error('horizon unavailable');
      },
      loadContract: async () => ({
        deployedByApplicant: 'yes',
        attribution: { wallet: applicantWallet, method: 'indexer' },
        deployer: { address: applicantWallet, factoryCreated: false },
        verification: { status: 'verified' },
        activity: {
          invocations30d: 1,
          distinctCallers30d: 1,
          lastActivity: '2026-12-21T00:00:00.000Z',
          countedSince: '2026-11-01T00:00:00.000Z',
          totalIsFloor: false,
          source: 'db',
        },
        invocationRows: [{ sourceAccount: otherFunded }],
      }),
    }),
  );
  assert.equal(failedFunding.ok, true);
  if (failedFunding.ok) {
    assert.equal(failedFunding.data.contracts[0]!.activity.callers?.othersFundedByApplicant, null);
  }

  // Response with activity.callers validates against the OpenAPI schema.
  const handler = evidenceHandler(() =>
    baseDeps({
      getAccountCreator: async (acct) => (acct === otherFunded ? applicantWallet : 'G' + 'Z'.repeat(55)),
      loadContract: async () => ({
        deployedByApplicant: 'yes',
        attribution: { wallet: applicantWallet, method: 'indexer' },
        deployer: { address: applicantWallet, factoryCreated: false },
        verification: { status: 'verified', signedCount: 1 },
        activity: {
          invocations30d: 2,
          distinctCallers30d: 2,
          lastActivity: '2026-12-21T00:00:00.000Z',
          countedSince: '2026-11-01T00:00:00.000Z',
          totalIsFloor: false,
          source: 'db',
        },
        invocationRows: [{ sourceAccount: applicantWallet }, { sourceAccount: otherFunded }],
      }),
    }),
  );
  const httpRes = await handler(new Request(`http://localhost/api/v1/evidence?handle=alice&contracts=${C1}`));
  assert.equal(httpRes.status, 200);
  await expectMatchesSchema(httpRes.clone(), 'getEvidence', 200);
  const httpBody = (await httpRes.json()) as {
    data: { contracts: Array<{ activity: { callers?: { othersFundedByApplicant: number | null } } }> };
  };
  assert.equal(httpBody.data.contracts[0]!.activity.callers?.othersFundedByApplicant, 1);
  assertNoForbiddenKeys(httpBody);
});
