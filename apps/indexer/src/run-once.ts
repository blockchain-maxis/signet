import { logger } from './logger.js';
import type { TickSummary } from './tick.js';

/**
 * One tick at a time across processes, and the one-shot mode that runs a
 * single tick and exits (`INDEXER_RUN_ONCE=true`).
 *
 * Two indexers on one database would race on every cursor, so every tick, in
 * both modes, runs under a Postgres advisory lock. As in `tick.ts`, what
 * touches the database is passed in.
 */

/** The advisory lock's name. One fixed name until instances are named (#1230). */
export const TICK_LOCK_NAME = 'signet-indexer:main';

export interface TickLock {
  /** False when another process holds the lock. Never waits. */
  tryAcquire: () => Promise<boolean>;
  release: () => Promise<void>;
}

/** The two raw queries the lock needs, as Prisma exposes them. */
export interface LockClient {
  $queryRaw: <T>(query: TemplateStringsArray, ...values: unknown[]) => PromiseLike<T>;
}

/**
 * A session-level advisory lock. The session matters: the client passed here
 * must hold exactly one connection, or the unlock can be sent on a connection
 * that never took the lock. A process that dies releases it with its
 * connection.
 */
export function advisoryLock(client: LockClient, name: string = TICK_LOCK_NAME): TickLock {
  return {
    async tryAcquire() {
      const rows = await client.$queryRaw<Array<{ locked: boolean }>>`
        SELECT pg_try_advisory_lock(hashtext(${name})) AS locked`;
      return rows[0]?.locked === true;
    },
    async release() {
      await client.$queryRaw`SELECT pg_advisory_unlock(hashtext(${name})) AS unlocked`;
    },
  };
}

/** `url` limited to a single pooled connection, for the lock's client. */
export function singleConnectionUrl(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set('connection_limit', '1');
  return parsed.toString();
}

export type LockedTick<T> = { skipped: true } | { skipped: false; value: T };

/** Runs `tick` while holding the lock, or skips it when another process does. */
export async function withTickLock<T>(
  lock: TickLock,
  tick: () => Promise<T>,
): Promise<LockedTick<T>> {
  if (!(await lock.tryAcquire())) {
    logger.info({}, 'tick.lockHeld');
    return { skipped: true };
  }
  try {
    return { skipped: false, value: await tick() };
  } finally {
    try {
      await lock.release();
    } catch (err) {
      // Closing the connection releases it anyway, and this must not replace
      // the tick's own error.
      logger.warn({ error: String(err) }, 'tick.unlockFailed');
    }
  }
}

export interface RunOnceOptions {
  lock: TickLock;
  tick: () => Promise<Pick<TickSummary, 'failedWorkers'>>;
  markAlive: () => Promise<void>;
}

/**
 * One locked tick. Resolves to the process exit code: 1 when a worker failed,
 * 0 otherwise. A skipped tick is 0, because an overlap is not an error.
 */
export async function runOnce({ lock, tick, markAlive }: RunOnceOptions): Promise<number> {
  const outcome = await withTickLock(lock, tick);
  if (outcome.skipped) return 0;
  await markAlive();
  return outcome.value.failedWorkers.length === 0 ? 0 : 1;
}
