/**
 * Where a page render spends its time (#1118). Each slow stage is wrapped in
 * `timed`, and the page emits one `render.timing` log line once its response
 * has been sent. Server-only.
 */
import { cache } from 'react';
import { logger } from '../logger.ts';

export interface TimingRecorder {
  /** Run `fn`, adding its duration to `stage` whether it resolves or throws. */
  timed<T>(stage: string, fn: () => Promise<T> | T): Promise<T>;
  /** Milliseconds per stage, summed over every call. */
  stages(): Record<string, number>;
}

export function createTimingRecorder(now: () => number = () => performance.now()): TimingRecorder {
  const totals = new Map<string, number>();
  return {
    async timed(stage, fn) {
      const start = now();
      try {
        return await fn();
      } finally {
        totals.set(stage, (totals.get(stage) ?? 0) + (now() - start));
      }
    },
    stages: () => Object.fromEntries([...totals].map(([k, v]) => [k, Math.round(v)])),
  };
}

/** True on its first call only. */
export function createFirstCallFlag(): () => boolean {
  let first = true;
  return () => {
    const was = first;
    first = false;
    return was;
  };
}

const takeFirstRequest = createFirstCallFlag();

/**
 * One recorder per request: React `cache()` shares it between the layout,
 * `generateMetadata` and the page. Outside a server render it is not shared,
 * so `timed` still runs `fn` but nothing reports the duration.
 */
const requestRecorder = cache(() => createTimingRecorder());

export function timed<T>(stage: string, fn: () => Promise<T> | T): Promise<T> {
  return requestRecorder().timed(stage, fn);
}

/**
 * Call while rendering and hand the result to `after()`: the request is
 * captured now, and the line is written once every stage has finished.
 * `firstRequest` marks a cold instance.
 */
export function renderTimingReport(route: string): () => void {
  const recorder = requestRecorder();
  const firstRequest = takeFirstRequest();
  return () => {
    logger.info({ route, firstRequest, stages: recorder.stages() }, 'render.timing');
  };
}
