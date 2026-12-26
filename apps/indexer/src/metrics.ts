import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { logger } from './logger.js';
import type { TickSummary } from './tick.js';

/**
 * Prometheus metrics for the indexer, and the opt-in HTTP endpoint that
 * serves them (`INDEXER_METRICS_PORT`, see docs/INDEXER.md "Metrics").
 *
 * `runTick` reports through the small {@link TickMetrics} interface, so the
 * tick tests need no server and the indexer pays nothing when the endpoint is
 * off. Everything lives in memory and starts from zero on a restart, which is
 * what Prometheus expects of counters.
 */

/** What a tick reports. `runTick` calls these when it is given a sink. */
export interface TickMetrics {
  /** One worker call finished; `ok` is false when it threw. */
  workerRan(worker: string, ok: boolean): void;
  /** A tick finished, with the summary it logged as `tick.summary`. */
  tickFinished(summary: TickSummary): void;
}

/**
 * The counts of `TickSummary`, each exported as `signet_indexer_<name>_total`.
 * Typed against the summary, so a new count that is not listed here fails the
 * typecheck rather than going missing from `/metrics`.
 */
const SUMMARY_COUNTS = {
  walletsScanned: ['wallets_scanned', 'Wallets the deployment worker scanned.'],
  eventsDecoded: ['events_decoded', 'Registry events the attestation worker decoded.'],
  verificationEventsDecoded: [
    'verification_events_decoded',
    'Attestation registry events the verification worker decoded.',
  ],
  contractsFound: ['contracts_found', 'New contract deployments found.'],
  walletsStopped: ['wallets_stopped', 'Wallets whose scan stopped early.'],
  opsUpserted: ['ops_upserted', 'Operation rows written.'],
  invocationsUpserted: ['invocations_upserted', 'ContractInvocation rows written.'],
  gapsRecorded: [
    'gaps_recorded',
    'Ledger ranges the invocations worker skipped, recorded as gaps.',
  ],
  snapshotsWritten: ['snapshots_written', 'ContractSnapshot rows written.'],
  wasmChanged: ['wasm_changed', 'Contracts whose executable changed.'],
  opsPruned: ['ops_pruned', 'Operation rows pruned.'],
  snapshotsPruned: ['snapshots_pruned', 'ContractSnapshot rows pruned.'],
  invocationsPruned: ['invocations_pruned', 'ContractInvocation rows pruned.'],
  pairingsPruned: ['pairings_pruned', 'Pairing rows pruned.'],
  gapsPruned: ['gaps_pruned', 'ContractInvocationGap rows pruned.'],
} as const satisfies Record<
  Exclude<keyof TickSummary, 'failedWorkers' | 'durationMs'>,
  readonly [string, string]
>;

type SummaryCount = keyof typeof SUMMARY_COUNTS;

const PREFIX = 'signet_indexer_';

/** Escapes a label value as the text format requires. */
function labelValue(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

/** The indexer's metrics, and what `/healthz` reads. */
export class IndexerMetrics implements TickMetrics {
  private ticks = 0;
  private lastTickDurationS: number | null = null;
  private lastTickAtMs: number | null = null;
  private readonly counts = new Map<SummaryCount, number>();
  /** Per worker, in the order first seen: failures, and the last success. */
  private readonly workers = new Map<string, { failures: number; lastSuccessMs: number | null }>();
  private readonly cursorLag = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {
    for (const key of Object.keys(SUMMARY_COUNTS) as SummaryCount[]) this.counts.set(key, 0);
  }

  workerRan(worker: string, ok: boolean): void {
    const w = this.workers.get(worker) ?? { failures: 0, lastSuccessMs: null };
    if (ok) w.lastSuccessMs = this.now();
    else w.failures += 1;
    this.workers.set(worker, w);
  }

  tickFinished(summary: TickSummary): void {
    this.ticks += 1;
    this.lastTickDurationS = summary.durationMs / 1000;
    this.lastTickAtMs = this.now();
    for (const key of Object.keys(SUMMARY_COUNTS) as SummaryCount[]) {
      this.counts.set(key, (this.counts.get(key) ?? 0) + summary[key]);
    }
  }

  /** Ledgers between the network's latest ledger and each stored cursor. */
  setCursorLag(cursor: string, ledgers: number): void {
    this.cursorLag.set(cursor, Math.max(0, ledgers));
  }

  /** When the last tick finished, or null before the first. */
  lastTickFinishedAt(): number | null {
    return this.lastTickAtMs;
  }

  /** The Prometheus text exposition format, version 0.0.4. */
  render(): string {
    const out: string[] = [];
    const family = (name: string, type: 'counter' | 'gauge', help: string, samples: string[]) => {
      if (samples.length === 0) return;
      out.push(`# HELP ${PREFIX}${name} ${help}`, `# TYPE ${PREFIX}${name} ${type}`, ...samples);
    };
    const sample = (name: string, value: number, labels?: Record<string, string>) => {
      const l = labels
        ? `{${Object.entries(labels)
            .map(([k, v]) => `${k}="${labelValue(v)}"`)
            .join(',')}}`
        : '';
      return `${PREFIX}${name}${l} ${value}`;
    };

    family('ticks_total', 'counter', 'Ticks finished since the indexer started.', [
      sample('ticks_total', this.ticks),
    ]);
    family(
      'tick_duration_seconds',
      'gauge',
      'How long the last finished tick took.',
      this.lastTickDurationS === null
        ? []
        : [sample('tick_duration_seconds', this.lastTickDurationS)],
    );
    family(
      'last_tick_timestamp_seconds',
      'gauge',
      'Unix time the last tick finished.',
      this.lastTickAtMs === null
        ? []
        : [sample('last_tick_timestamp_seconds', this.lastTickAtMs / 1000)],
    );
    for (const [key, [name, help]] of Object.entries(SUMMARY_COUNTS) as [
      SummaryCount,
      readonly [string, string],
    ][]) {
      family(`${name}_total`, 'counter', help, [
        sample(`${name}_total`, this.counts.get(key) ?? 0),
      ]);
    }
    const workers = [...this.workers];
    family(
      'worker_failures_total',
      'counter',
      'Worker calls that threw, by worker. The tick still finishes.',
      workers.map(([worker, w]) => sample('worker_failures_total', w.failures, { worker })),
    );
    family(
      'worker_last_success_timestamp_seconds',
      'gauge',
      'Unix time each worker last finished without throwing.',
      workers
        .filter(([, w]) => w.lastSuccessMs !== null)
        .map(([worker, w]) =>
          sample('worker_last_success_timestamp_seconds', (w.lastSuccessMs as number) / 1000, {
            worker,
          }),
        ),
    );
    family(
      'cursor_lag_ledgers',
      'gauge',
      "Ledgers between the network's latest ledger and each stored cursor.",
      [...this.cursorLag].map(([cursor, lag]) => sample('cursor_lag_ledgers', lag, { cursor })),
    );
    return `${out.join('\n')}\n`;
  }
}

/** What {@link refreshCursorLag} reads. */
export interface CursorLagSource {
  latestLedger: () => Promise<number>;
  cursors: () => Promise<Array<{ id: string; lastLedger: number }>>;
}

/**
 * Sets `cursor_lag_ledgers` for every stored cursor. A failed read is logged
 * and keeps the previous values: a lag that stops moving is still visible
 * next to `worker_failures_total`.
 */
export async function refreshCursorLag(
  metrics: IndexerMetrics,
  source: CursorLagSource,
): Promise<void> {
  try {
    const [latest, cursors] = await Promise.all([source.latestLedger(), source.cursors()]);
    for (const c of cursors) metrics.setCursorLag(c.id, latest - c.lastLedger);
  } catch (err) {
    logger.warn({ error: String(err) }, 'metrics.cursorLagFailed');
  }
}

export interface MetricsServerOptions {
  metrics: IndexerMetrics;
  /** 0 picks a free port. */
  port: number;
  host: string;
  /** `/healthz` is 503 when no tick finished within this. */
  livenessMaxAgeMs: number;
  now?: () => number;
}

/**
 * Serves `GET /metrics` and `GET /healthz` from `node:http`. Resolves once
 * listening, with the bound port and a `close`.
 */
export async function startMetricsServer(
  options: MetricsServerOptions,
): Promise<{ port: number; close: () => Promise<void> }> {
  const now = options.now ?? Date.now;
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' }).end();
      return;
    }
    if (path === '/metrics') {
      res
        .writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' })
        .end(req.method === 'HEAD' ? undefined : options.metrics.render());
      return;
    }
    if (path === '/healthz') {
      const last = options.metrics.lastTickFinishedAt();
      const ageMs = last === null ? null : now() - last;
      const ok = ageMs !== null && ageMs <= options.livenessMaxAgeMs;
      res
        .writeHead(ok ? 200 : 503, { 'content-type': 'application/json' })
        .end(
          req.method === 'HEAD'
            ? undefined
            : JSON.stringify({ ok, lastTickAgeMs: ageMs, maxAgeMs: options.livenessMaxAgeMs }),
        );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  logger.info({ host: options.host, port }, 'metrics.listening');
  return {
    port,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}
