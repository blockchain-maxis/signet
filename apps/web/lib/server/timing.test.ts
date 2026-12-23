import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFirstCallFlag, createTimingRecorder } from './timing.ts';

/** A clock that only moves when told to. */
function clock() {
  let t = 0;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

test('stages are recorded and summed', async () => {
  const c = clock();
  const recorder = createTimingRecorder(c.now);
  const value = await recorder.timed('a', () => {
    c.advance(10);
    return 'done';
  });
  await recorder.timed('a', async () => void c.advance(5));
  await recorder.timed('b', () => void c.advance(7));
  assert.equal(value, 'done');
  assert.deepEqual(recorder.stages(), { a: 15, b: 7 });
});

test('a throwing stage still records its time and rethrows', async () => {
  const c = clock();
  const recorder = createTimingRecorder(c.now);
  const boom = new Error('boom');
  await assert.rejects(
    recorder.timed('a', async () => {
      c.advance(3);
      throw boom;
    }),
    boom,
  );
  assert.deepEqual(recorder.stages(), { a: 3 });
});

test('the first-request flag flips once', () => {
  const take = createFirstCallFlag();
  assert.deepEqual([take(), take(), take()], [true, false, false]);
});
