import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runOnce, singleConnectionUrl, withTickLock, type TickLock } from './run-once.js';
import { runTick, type TickWorkers } from './tick.js';

function fakeLock(free = true) {
  const state = { acquired: 0, released: 0 };
  const lock: TickLock = {
    tryAcquire: async () => {
      if (!free) return false;
      state.acquired += 1;
      return true;
    },
    release: async () => {
      state.released += 1;
    },
  };
  return { lock, state };
}

/** Workers that record their names; `failing` ones throw. */
function fakeWorkers(failing: string[] = []) {
  const ran: string[] = [];
  const worker =
    <T>(name: string, result: T) =>
    async (): Promise<T> => {
      ran.push(name);
      if (failing.includes(name)) throw new Error(`${name} down`);
      return result;
    };
  const workers: TickWorkers = {
    attestation: worker('attestation', { eventsDecoded: 0 }),
    verification: worker('verification', { verificationEventsDecoded: 0 }),
    deployment: worker('deployment', {
      highestLedger: 0,
      walletsScanned: 0,
      contractsFound: 0,
      walletsStopped: 0,
    }),
    activity: worker('activity', { snapshotsWritten: 0 }),
    operations: worker('operations', { opsUpserted: 0 }),
    executableRefresh: worker('executable-refresh', { wasmChanged: 0 }),
    saveCursor: async () => {},
  };
  return { workers, ran };
}

test('one-shot: all workers ok exits 0 and refreshes liveness', async () => {
  const { lock, state } = fakeLock();
  const { workers, ran } = fakeWorkers();
  let alive = 0;
  const code = await runOnce({
    lock,
    tick: () => runTick(workers),
    markAlive: async () => {
      alive += 1;
    },
  });
  assert.equal(code, 0);
  assert.equal(ran.length, 5);
  assert.equal(alive, 1);
  assert.deepEqual(state, { acquired: 1, released: 1 });
});

test('one-shot: a failing worker exits 1 and still releases the lock', async () => {
  const { lock, state } = fakeLock();
  const { workers } = fakeWorkers(['activity']);
  const code = await runOnce({ lock, tick: () => runTick(workers), markAlive: async () => {} });
  assert.equal(code, 1);
  assert.equal(state.released, 1);
});

test('one-shot: a held lock skips the tick, runs no worker and exits 0', async () => {
  const { lock, state } = fakeLock(false);
  const { workers, ran } = fakeWorkers();
  const code = await runOnce({
    lock,
    tick: () => runTick(workers),
    markAlive: async () => assert.fail('a skipped tick is not a completed tick'),
  });
  assert.equal(code, 0);
  assert.deepEqual(ran, []);
  assert.equal(state.released, 0);
});

test('the lock is released when the tick throws', async () => {
  const { lock, state } = fakeLock();
  await assert.rejects(
    withTickLock(lock, async () => {
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(state.released, 1);
});

test("a failed unlock does not replace the tick's result", async () => {
  const lock: TickLock = {
    tryAcquire: async () => true,
    release: async () => {
      throw new Error('connection lost');
    },
  };
  assert.deepEqual(await withTickLock(lock, async () => 7), { skipped: false, value: 7 });
});

test('singleConnectionUrl keeps the other parameters and caps the pool at one', () => {
  const url = new URL(
    singleConnectionUrl('postgresql://u:p@host:5432/db?schema=public&connection_limit=10'),
  );
  assert.equal(url.searchParams.get('schema'), 'public');
  assert.equal(url.searchParams.get('connection_limit'), '1');
});
