import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directoryEmptyState, type DirectoryEmptyStateInput } from './directory-copy.ts';

const base: DirectoryEmptyStateInput = {
  registryConfigured: true,
  boundTotal: 4,
  source: 'database',
  totalCandidates: 4,
  totalPages: 1,
  q: '',
  archivedOnPage: 0,
};
const message = (over: Partial<DirectoryEmptyStateInput>) =>
  directoryEmptyState({ ...base, ...over }).message;

test('all archived: says they are recorded, archived and restorable', () => {
  assert.deepEqual(directoryEmptyState({ ...base, archivedOnPage: 4 }), {
    message:
      '4 handles are recorded; 4 are archived (their on-chain entry expired and can be restored).',
    invite: false,
  });
  assert.equal(
    message({ boundTotal: 1, totalCandidates: 1, archivedOnPage: 1 }),
    '1 handle is recorded; 1 is archived (its on-chain entry expired and can be restored).',
  );
});

test('mixed: counts only the archived ones, and never says none resolve', () => {
  for (const source of ['database', 'events'] as const) {
    assert.equal(
      message({ archivedOnPage: 1, source }),
      '4 handles are recorded; 1 is archived (its on-chain entry expired and can be restored).',
    );
  }
});

test('none bound and none archived: keeps the wording for each source', () => {
  assert.equal(
    message({}),
    "The registry's counter records 4 handles, but none of them resolve right now. Resolve a handle directly to confirm a live binding.",
  );
  assert.match(message({ source: 'events' }), /none were claimed recently enough/);
  assert.match(message({ source: 'events', boundTotal: 1 }), /1 handle, but it was not claimed/);
});

test('with several pages the copy speaks only for this page', () => {
  // Another page may hold live or archived handles this read did not confirm.
  assert.match(message({ totalPages: 2 }), /none of those on this page resolve right now/);
  assert.match(message({ totalPages: 2, archivedOnPage: 3 }), /; 3 on this page are archived/);
});

test('a search says which handles are archived', () => {
  assert.match(message({ q: 'al', archivedOnPage: 1 }), /; 1 matching "al" is archived/);
  assert.equal(
    message({ q: 'zz', totalCandidates: 0 }),
    'No handles matching "zz" were found.',
  );
});

test('an unreadable counter does not hide archived handles or invent a total', () => {
  assert.match(message({ boundTotal: null, archivedOnPage: 2 }), /^2 are archived/);
  assert.match(message({ boundTotal: null }), /unreachable/);
});

test('only an empty registry invites the first claim', () => {
  assert.equal(directoryEmptyState({ ...base, boundTotal: 0, totalCandidates: 0 }).invite, true);
  assert.equal(directoryEmptyState({ ...base, registryConfigured: false }).invite, false);
});
