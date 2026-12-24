import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeUsageDays, utcDay, type UsageDay, type UsageInvocation } from './usage.ts';

const NOW = new Date('2026-09-27T12:00:00Z');

function call(
  txHash: string,
  at: string,
  ledger: number,
  sourceAccount = 'GALICE',
  successful = true,
): UsageInvocation {
  return { txHash, createdAt: new Date(at), ledger, sourceAccount, successful };
}

function stored(
  day: string,
  invocations: number,
  firstLedger: number,
  lastLedger: number,
  partial = false,
): UsageDay {
  return {
    day: new Date(`${day}T00:00:00Z`),
    invocations,
    failedInvocations: 0,
    distinctSourceAccounts: invocations,
    firstLedger,
    lastLedger,
    partial,
  };
}

const days = (out: UsageDay[]) => out.map((d) => d.day.toISOString().slice(0, 10));

test('utcDay cuts at 00:00 UTC', () => {
  assert.equal(
    utcDay(new Date('2026-09-25T23:59:59.999Z')).toISOString(),
    '2026-09-25T00:00:00.000Z',
  );
  assert.equal(utcDay(new Date('2026-09-26T00:00:00Z')).toISOString(), '2026-09-26T00:00:00.000Z');
});

test('a transaction counts once however many rows it has', () => {
  const [day] = computeUsageDays(
    [call('tx-1', '2026-09-25T10:00:00Z', 100), call('tx-1', '2026-09-25T10:00:00Z', 100)],
    [],
    [],
    NOW,
  );
  assert.equal(day!.invocations, 1);
  assert.equal(day!.distinctSourceAccounts, 1);
});

test('a day whose oldest rows were pruned keeps its fuller counts and is not rewritten', () => {
  // Stored with 3 calls from ledgers 90-110; only the last remains.
  const out = computeUsageDays(
    [call('tx-3', '2026-09-25T20:00:00Z', 110), call('tx-4', '2026-09-26T10:00:00Z', 200)],
    [stored('2026-09-25', 3, 90, 110, true)],
    [],
    NOW,
  );
  assert.deepEqual(days(out), ['2026-09-26'], '09-25 would not change, so it is not written');
});

test('new rows on a stored day raise its counts', () => {
  const [day] = computeUsageDays(
    [call('tx-1', '2026-09-26T08:00:00Z', 200), call('tx-2', '2026-09-26T09:00:00Z', 210, 'GBOB')],
    [stored('2026-09-25', 1, 100, 100, true), stored('2026-09-26', 1, 200, 200)],
    [],
    NOW,
  );
  assert.equal(day!.invocations, 2);
  assert.equal(day!.distinctSourceAccounts, 2);
  assert.equal(day!.lastLedger, 210);
  assert.equal(day!.partial, false);
});

test('a gap between two captured days marks both, and one elsewhere marks neither', () => {
  const rows = [
    call('tx-1', '2026-09-23T10:00:00Z', 100),
    call('tx-2', '2026-09-24T10:00:00Z', 200),
    call('tx-3', '2026-09-25T10:00:00Z', 300),
    call('tx-4', '2026-09-26T10:00:00Z', 400),
  ];
  const partial = (gaps: Array<{ fromLedger: number; toLedger: number }>) =>
    computeUsageDays(rows, [], gaps, NOW).map((d) => [d.day.toISOString().slice(0, 10), d.partial]);

  // Ledgers 250-260 lie between 09-24's last call and 09-25's first: either day may hold them.
  assert.deepEqual(partial([{ fromLedger: 250, toLedger: 260 }]), [
    ['2026-09-23', true],
    ['2026-09-24', true],
    ['2026-09-25', true],
    ['2026-09-26', false],
  ]);
  assert.deepEqual(partial([]), [
    ['2026-09-23', true],
    ['2026-09-24', false],
    ['2026-09-25', false],
    ['2026-09-26', false],
  ]);
});

test('the first captured day stays the first after its rows are pruned', () => {
  // 09-24 is stored but has no rows left; 09-25 is not the first day.
  const [day] = computeUsageDays(
    [call('tx-2', '2026-09-25T10:00:00Z', 200)],
    [stored('2026-09-24', 1, 100, 100, true)],
    [],
    NOW,
  );
  assert.equal(day!.partial, false);
});
