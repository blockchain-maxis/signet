/**
 * @file apps/web/lib/profile-cache.ts
 *
 * The handle-to-profile resolution for `/p/{handle}`, remembered across
 * requests (#1119). Without it every view of a profile repeats the database
 * query or the registry simulation (`generateMetadata` and the page share one
 * through React's `cache`), and the page sends nothing until it is done.
 *
 * Lifetimes, keys and what is never cached are in the table in
 * `./server/contract-cache.ts`. In short: a live binding is remembered for 60 s
 * in Next's data cache, tagged `profile:{handle}`; a handle the registry says is
 * unbound for 15 s in process; anything resolved through an unavailable layer,
 * and an archived binding, not at all.
 *
 * The rest of the app (the dashboard, the API, the social card) keeps
 * `getProfile`, which is per request only: a developer who has just claimed a
 * handle sees it at once there.
 */
import { cache } from 'react';
import { REGISTRY_CONTRACT_ID } from './chain.ts';
import {
  isValidHandle,
  resolveProfileWithDeps,
  type Profile,
  type ProfileResolution,
} from './profiles.ts';
import {
  MissMemo,
  PROFILE_HIT_TTL_SECONDS,
  PROFILE_MISS_TTL_SECONDS,
  nextDataCache,
  profileTag,
  type DataCache,
} from './server/contract-cache.ts';

export interface ProfileCacheDeps {
  /** Cross-request store for live bindings. Defaults to Next's data cache. */
  dataCache?: DataCache;
  /** In-process memory of unbound handles. Defaults to one per instance. */
  misses?: MissMemo;
  /** The uncached lookup. Defaults to the database, then the registry. */
  resolve?: (handle: string) => Promise<ProfileResolution>;
}

const instanceMisses = new MissMemo(PROFILE_MISS_TTL_SECONDS);

/**
 * `resolveProfileWithDeps` behind the cross-request caches. The registry id is
 * part of every key, so pointing an instance at another registry never serves
 * the old one's bindings.
 */
export async function getCachedProfileWithDeps(
  handle: string,
  deps: ProfileCacheDeps = {},
): Promise<Profile | null> {
  // Not a handle at all: nothing to look up, and nothing worth remembering.
  if (!isValidHandle(handle)) return null;

  const misses = deps.misses ?? instanceMisses;
  const missKey = `${REGISTRY_CONTRACT_ID}|${handle}`;
  if (misses.has(missKey)) return null;

  const resolve = deps.resolve ?? ((h: string) => resolveProfileWithDeps(h));
  let unbound = false;
  // Wrapped in an object: the data cache stores JSON, and a bare null is the
  // value most likely to be mistaken for "nothing stored".
  const { profile } = await (deps.dataCache ?? nextDataCache).remember<{
    profile: Profile | null;
  }>({
    key: ['profile', REGISTRY_CONTRACT_ID, handle],
    tags: [profileTag(handle)],
    ttlSeconds: PROFILE_HIT_TTL_SECONDS,
    compute: async () => {
      const result = await resolve(handle);
      unbound = result.answered && result.profile === null;
      const live = result.profile !== null && result.profile.archived !== true;
      return { value: { profile: result.profile }, cache: result.answered && live };
    },
  });
  if (unbound) misses.remember(missKey);
  return profile;
}

/**
 * The profile route's resolution: cached across requests, and deduplicated
 * within one render, so `generateMetadata` and the page share a single lookup.
 */
export const getCachedProfile = cache((handle: string) => getCachedProfileWithDeps(handle));
