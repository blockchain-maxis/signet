import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  countOthersFundedByApplicant,
  splitCallerTraffic,
} from './evidence-callers.ts';

test('contract called only by applicant reports others.invocations: 0', () => {
  const res = splitCallerTraffic(
    [{ sourceAccount: 'GA' }, { sourceAccount: 'GA' }],
    ['GA'],
  );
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

  const failed = await countOthersFundedByApplicant(
    [{ sourceAccount: 'GB' }],
    ['GA'],
    {
      getCreator: async () => {
        throw new Error('horizon 429');
      },
    },
  );
  assert.equal(failed, null);
});
