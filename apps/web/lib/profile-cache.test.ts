import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getCachedProfileWithDeps } from './profile-cache.ts';
import { resolveProfileWithDeps, type Profile, type ProfileResolution } from './profiles.ts';
import {
  MissMemo,
  PROFILE_HIT_TTL_SECONDS,
  PROFILE_MISS_TTL_SECONDS,
  createMemoryDataCache,
  profileTag,
} from './server/contract-cache.ts';

const BOUND: Profile = {
  name: 'Alice',
  wallet: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
  bio: '',
  joined: '2026-01-01',
  source: 'database',
};

/** A hand-moved clock, in milliseconds. */
function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (seconds: number) => void (t += seconds * 1000) };
}

/** The uncached lookup, with a call counter and a swappable answer. */
function setup(initial: ProfileResolution) {
  const c = clock();
  const dataCache = createMemoryDataCache(c.now);
  const misses = new MissMemo(PROFILE_MISS_TTL_SECONDS, c.now);
  const lookup = {
    calls: 0,
    answer: initial,
    resolve: async () => {
      lookup.calls += 1;
      return lookup.answer;
    },
  };
  const load = (handle = 'alice') =>
    getCachedProfileWithDeps(handle, { dataCache, misses, resolve: lookup.resolve });
  return { c, dataCache, misses, lookup, load };
}

test('two loads of a bound handle within its lifetime resolve it once', async () => {
  const { c, lookup, load } = setup({ profile: BOUND, answered: true });

  assert.deepEqual(await load(), BOUND);
  c.advance(PROFILE_HIT_TTL_SECONDS - 1);
  assert.deepEqual(await load(), BOUND);
  assert.equal(lookup.calls, 1);

  // Past the lifetime the next load resolves it again.
  c.advance(2);
  assert.deepEqual(await load(), BOUND);
  assert.equal(lookup.calls, 2);
});

test('a bound handle carries the profile:{handle} tag, so revalidating the tag drops it', async () => {
  const { dataCache, lookup, load } = setup({ profile: BOUND, answered: true });

  await load();
  dataCache.clear(profileTag('alice'));
  await load();
  assert.equal(lookup.calls, 2);
});

test('an unavailable result is not remembered, a hit or a miss', async () => {
  // The database failed and the chain answered: a profile without the
  // database's display fields, so serving it is fine but keeping it is not.
  const degraded = setup({ profile: { ...BOUND, source: 'chain' }, answered: false });
  assert.equal((await degraded.load())?.source, 'chain');
  await degraded.load();
  assert.equal(degraded.lookup.calls, 2);

  // The RPC was unreachable: a miss that is no answer.
  const outage = setup({ profile: null, answered: false });
  assert.equal(await outage.load(), null);
  assert.equal(await outage.load(), null);
  assert.equal(outage.lookup.calls, 2);

  // Once the layer is back, its answer is served straight away.
  outage.lookup.answer = { profile: BOUND, answered: true };
  assert.deepEqual(await outage.load(), BOUND);
});

test('an unbound handle is remembered for the miss lifetime only', async () => {
  const { c, lookup, load } = setup({ profile: null, answered: true });

  assert.equal(await load(), null);
  c.advance(PROFILE_MISS_TTL_SECONDS - 1);
  assert.equal(await load(), null);
  assert.equal(lookup.calls, 1);

  // Claimed meanwhile: it renders as soon as the miss expires, well before a
  // hit's lifetime would have.
  lookup.answer = { profile: BOUND, answered: true };
  c.advance(2);
  assert.deepEqual(await load(), BOUND);
  assert.equal(lookup.calls, 2);
  assert.ok(PROFILE_MISS_TTL_SECONDS < PROFILE_HIT_TTL_SECONDS);
});

test('an archived binding is not remembered, so a restore shows on the next load', async () => {
  const archived: Profile = { ...BOUND, wallet: '', source: 'chain', archived: true };
  const { lookup, load } = setup({ profile: archived, answered: true });

  assert.equal((await load())?.archived, true);
  lookup.answer = { profile: BOUND, answered: true };
  assert.deepEqual(await load(), BOUND);
  assert.equal(lookup.calls, 2);
});

test('handles are cached apart, and a string that is not a handle is never looked up', async () => {
  const { lookup, load } = setup({ profile: BOUND, answered: true });

  await load('alice');
  await load('bob');
  assert.equal(lookup.calls, 2);

  assert.equal(await load('Not A Handle!'), null);
  assert.equal(lookup.calls, 2);
});

// --- resolveProfileWithDeps: what counts as an answer --------------------------

test('a database row is an answer; a failed query falls through but is not one', async () => {
  const row = await resolveProfileWithDeps('alice', {
    db: { findProfile: async () => BOUND } as never,
  });
  assert.deepEqual(row, { profile: BOUND, answered: true });

  // No registry is configured in tests, so the chain layer gives no answer
  // either way; the failed query alone must already make this unanswered.
  const failed = await resolveProfileWithDeps('alice', {
    db: {
      findProfile: async () => {
        throw new Error('connection refused');
      },
    } as never,
  });
  assert.deepEqual(failed, { profile: null, answered: false });
});
