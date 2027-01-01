import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  countOthersFundedByApplicant,
  createCachedAccountCreator,
  fetchAccountCreatorFromHorizon,
  splitCallerTraffic,
} from './evidence-callers.ts';

test('contract called only by applicant reports others.invocations: 0', () => {
  const res = splitCallerTraffic([{ sourceAccount: 'GA' }, { sourceAccount: 'GA' }], ['GA']);
  assert.deepEqual(res, {
    applicantWallets: { invocations: 2, accounts: 1 },
    others: { invocations: 0, accounts: 0 },
  });
});

test('mixed contract splits applicant and other callers correctly', () => {
  const res = splitCallerTraffic(
    [
      { sourceAccount: 'GA' },
      { sourceAccount: 'GB' },
      { sourceAccount: 'GC' },
      { sourceAccount: 'GB' },
    ],
    ['GA'],
  );
  assert.deepEqual(res, {
    applicantWallets: { invocations: 1, accounts: 1 },
    others: { invocations: 3, accounts: 2 },
  });
});

test('caller funded by applicant is counted; Horizon failure returns null', async () => {
  const count = await countOthersFundedByApplicant(
    [{ sourceAccount: 'GB' }, { sourceAccount: 'GC' }],
    ['GA'],
    {
      getCreator: async (acct) => (acct === 'GB' ? 'GA' : 'GZ'),
    },
  );
  assert.equal(count, 1);

  const failed = await countOthersFundedByApplicant([{ sourceAccount: 'GB' }], ['GA'], {
    getCreator: async () => {
      throw new Error('horizon 429');
    },
  });
  assert.equal(failed, null);
});

test('fetchAccountCreatorFromHorizon extracts create_account funder, handles 404, throws on 500, and caches 24h', async () => {
  let calls = 0;
  const fakeFetch = (async (url: string | URL) => {
    calls++;
    const s = String(url);
    if (s.includes('GFUNDED')) {
      return new Response(
        JSON.stringify({
          _embedded: {
            records: [{ type: 'create_account', account: 'GFUNDED', funder: 'GAPPLICANT' }],
          },
        }),
        { status: 200 },
      );
    }
    if (s.includes('GMISSING')) {
      return new Response('not found', { status: 404 });
    }
    return new Response('rate limited', { status: 429 });
  }) as typeof fetch;

  const now = 1_000;
  const cached = createCachedAccountCreator(
    (acct) => fetchAccountCreatorFromHorizon(acct, { horizonUrl: 'https://horizon.test', fetchImpl: fakeFetch }),
    { now: () => now },
  );

  assert.equal(await cached('GFUNDED'), 'GAPPLICANT');
  assert.equal(await cached('GFUNDED'), 'GAPPLICANT');
  assert.equal(calls, 1);

  assert.equal(await cached('GMISSING'), null);
  await assert.rejects(() => cached('GERROR'), /HTTP 429/);
});
