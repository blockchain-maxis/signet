/**
 * How long do the pages take, cold and warm? (#1118)
 *
 *   node --experimental-strip-types apps/web/scripts/measure-routes.mts \
 *     [--base <url>] [--paths /,/handles] [--runs 5] [--idle 0]
 *
 * For each path: wait `--idle` seconds (long enough, and the host recycles the
 * instance), then request it `--runs` times. The first request after the gap is
 * "cold", the rest are "warm". With `--idle 0` "cold" only means "first".
 *
 * No dependencies. `PRODUCTION_URL` overrides the default base.
 */
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const { values } = parseArgs({
  options: {
    base: { type: 'string' },
    paths: { type: 'string', default: '/,/handles' },
    runs: { type: 'string', default: '5' },
    idle: { type: 'string', default: '0' },
  },
});

const base = (
  values.base ??
  process.env.PRODUCTION_URL ??
  'https://signet-web-pearl.vercel.app'
).replace(/\/+$/, '');
const paths = values.paths.split(',').filter(Boolean);
const runs = Number(values.runs);
const idle = Number(values.idle);
if (!Number.isInteger(runs) || runs < 1 || !(idle >= 0) || paths.length === 0) {
  console.error('--runs needs a whole number of at least 1, --idle zero or more, --paths a path');
  process.exit(2);
}

interface Sample {
  ttfb: number;
  total: number;
}

async function measure(path: string): Promise<Sample | string> {
  const start = performance.now();
  try {
    const res = await fetch(`${base}${path}`, {
      headers: { 'user-agent': 'signet-measure-routes' },
      signal: AbortSignal.timeout(60_000),
    });
    const ttfb = performance.now() - start;
    await res.arrayBuffer();
    if (!res.ok) return `HTTP ${res.status}`;
    return { ttfb, total: performance.now() - start };
  } catch (error) {
    return error instanceof Error ? error.name : String(error);
  }
}

/** Nearest-rank percentile, in whole milliseconds; a dash with no samples. */
function percentile(samples: number[], p: number): number | string {
  if (samples.length === 0) return '-';
  const sorted = [...samples].sort((a, b) => a - b);
  return Math.round(sorted[Math.ceil((p / 100) * sorted.length) - 1]!);
}

const rows: Record<string, string | number>[] = [];
let succeeded = 0;

for (const path of paths) {
  if (idle > 0) await sleep(idle * 1000);
  const cold: Sample[] = [];
  const warm: Sample[] = [];
  for (let i = 0; i < runs; i++) {
    const result = await measure(path);
    if (typeof result === 'string') {
      console.error(`${path} request ${i + 1}: ${result}`);
      continue;
    }
    succeeded++;
    (i === 0 ? cold : warm).push(result);
  }
  for (const [kind, samples] of [
    ['cold', cold],
    ['warm', warm],
  ] as const) {
    const ttfb = samples.map((s) => s.ttfb);
    const total = samples.map((s) => s.total);
    rows.push({
      path,
      kind,
      n: samples.length,
      'ttfb p50': percentile(ttfb, 50),
      'ttfb p95': percentile(ttfb, 95),
      'total p50': percentile(total, 50),
      'total p95': percentile(total, 95),
    });
  }
}

console.log(`${base} · milliseconds · idle gap ${idle}s`);
console.table(rows);
process.exit(succeeded > 0 ? 0 : 1);
