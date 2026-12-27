/**
 * Indexer status command: reports worker heartbeats, cursor lag against RPC
 * retention, wallets waiting for a scan, and overdue contract WASM checks.
 *
 * Uses Prisma and Soroban RPC reads only (never writes).
 *
 * Usage:
 *   pnpm --filter @signet/indexer status [--json] [--help]
 *
 * Inside the indexer container:
 *   docker exec <container> pnpm --filter @signet/indexer status [--json]
 *
 * Exit codes:
 *   0  healthy
 *   1  tick stale beyond INDEXER_STALE_AFTER_MS (default: 600000 ms / 10 min)
 *   2  a worker is failing (lastFailureAt is newer than lastSuccessAt)
 *   3  an event cursor is outside the RPC's retention window
 */

export const DEFAULT_INDEXER_STALE_AFTER_MS = 10 * 60 * 1_000;
export const DEFAULT_EVENT_WINDOW_LEDGERS = 8_000;
export const DEFAULT_EXECUTABLE_REFRESH_MS = 21_600_000;

export const USAGE_TEXT = `Usage: pnpm --filter @signet/indexer status [--json] [--help]

Reports indexer heartbeats, cursor lag against Soroban RPC retention,
wallets waiting for a scan, and overdue contract WASM checks.

Options:
  --json    Print machine-readable JSON output
  --help    Show this help message

Exit codes:
  0  healthy
  1  tick stale beyond INDEXER_STALE_AFTER_MS (default: ${DEFAULT_INDEXER_STALE_AFTER_MS} ms)
  2  a worker is failing (lastFailureAt newer than lastSuccessAt)
  3  an event cursor is outside the RPC's retention window`;

export interface HeartbeatRow {
  worker: string;
  lastSuccessAt: Date | null;
  lastFailureAt: Date | null;
  lastError: string | null;
}

export interface CursorRow {
  id: string;
  lastLedger: number;
  updatedAt: Date;
}

/** The read-only slice of the Prisma client used by status. */
export interface StatusStore {
  indexerHeartbeat: {
    findMany(): Promise<HeartbeatRow[]>;
  };
  indexerCursor: {
    findMany(): Promise<CursorRow[]>;
  };
  wallet: {
    count(args: { where: { indexRequestedAt: { not: null } } }): Promise<number>;
  };
  contract: {
    count(args: {
      where: {
        OR: Array<{ wasmHashCheckedAt: null } | { wasmHashCheckedAt: { lt: Date } }>;
      };
    }): Promise<number>;
  };
}

export interface RpcHealthInfo {
  latestLedger: number | null;
  oldestLedger: number | null;
  source: 'getHealth' | 'getLatestLedger' | 'unavailable';
  error?: string;
}

export interface StatusRpc {
  getHealth(): Promise<RpcHealthInfo>;
}

export interface WorkerStatus {
  worker: string;
  instance: string;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  failing: boolean;
  stale?: boolean;
  ageMs?: number | null;
}

export interface CursorStatus {
  id: string;
  instance: string;
  lastLedger: number;
  updatedAt: string;
  lagLedgers: number | null;
  inRetention: boolean | null;
  isEventCursor: boolean;
  outsideRetention: boolean;
}

export interface InstanceStatus {
  instance: string;
  workers: WorkerStatus[];
  cursors: CursorStatus[];
}

export interface StatusReport {
  exitCode: 0 | 1 | 2 | 3;
  status: 'healthy' | 'stale' | 'failing' | 'cursor_out_of_retention';
  checkedAt: string;
  staleAfterMs: number;
  eventWindowLedgers: number;
  executableRefreshIntervalMs: number;
  rpc: {
    latestLedger: number | null;
    oldestLedger: number | null;
    oldestLedgerSource: 'rpc' | 'configured_window' | 'unavailable';
    source: RpcHealthInfo['source'];
    error?: string;
  };
  queues: {
    walletsWaitingScan: number;
    overdueWasmChecks: number;
  };
  workers: WorkerStatus[];
  cursors: CursorStatus[];
  instances: InstanceStatus[];
}

export interface StatusDeps {
  store: StatusStore;
  rpc: StatusRpc;
  now?: () => number;
  staleAfterMs?: number;
  eventWindowLedgers?: number;
  executableRefreshIntervalMs?: number;
}

export function getStaleAfterMs(env: NodeJS.ProcessEnv = process.env): number {
  const val = env.INDEXER_STALE_AFTER_MS;
  if (!val) return DEFAULT_INDEXER_STALE_AFTER_MS;
  const parsed = parseInt(val, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_INDEXER_STALE_AFTER_MS;
}

function positiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Splits an optional `#1230` instance suffix (`name:suffix`) from a row id. */
function parseInstance(id: string): { base: string; instance: string } {
  const idx = id.indexOf(':');
  if (idx === -1) return { base: id, instance: 'default' };
  const base = id.slice(0, idx);
  const instance = id.slice(idx + 1) || 'default';
  return { base, instance };
}

function isWorkerFailing(row: HeartbeatRow): boolean {
  if (!row.lastFailureAt) return false;
  if (!row.lastSuccessAt) return true;
  return row.lastFailureAt.getTime() > row.lastSuccessAt.getTime();
}

function isTickWorker(worker: string): boolean {
  return parseInstance(worker).base === 'tick';
}

function isEventCursorId(id: string): boolean {
  return ['attestation', 'verification'].includes(parseInstance(id).base);
}

export function createHttpStatusRpc(rpcUrl: string): StatusRpc {
  const call = async (method: string): Promise<Record<string, unknown>> => {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method }),
    });
    if (!res.ok) {
      throw new Error(`RPC ${method} failed: ${res.status} ${res.statusText}`);
    }
    const body = (await res.json()) as {
      result?: Record<string, unknown>;
      error?: { message?: string };
    };
    if (body.error) {
      throw new Error(body.error.message ?? `RPC ${method} error`);
    }
    return body.result ?? {};
  };

  return {
    async getHealth(): Promise<RpcHealthInfo> {
      try {
        const result = await call('getHealth');
        const latestLedger =
          typeof result.latestLedger === 'number' && Number.isFinite(result.latestLedger)
            ? result.latestLedger
            : null;
        const oldestLedger =
          typeof result.oldestLedger === 'number' && Number.isFinite(result.oldestLedger)
            ? result.oldestLedger
            : null;

        if (latestLedger !== null) {
          return { latestLedger, oldestLedger, source: 'getHealth' };
        }
      } catch (err) {
        try {
          const latest = await call('getLatestLedger');
          const sequence =
            typeof latest.sequence === 'number' && Number.isFinite(latest.sequence)
              ? latest.sequence
              : null;
          if (sequence !== null) {
            return { latestLedger: sequence, oldestLedger: null, source: 'getLatestLedger' };
          }
        } catch {
          // Fall through to unavailable with the getHealth error message.
        }
        return {
          latestLedger: null,
          oldestLedger: null,
          source: 'unavailable',
          error: err instanceof Error ? err.message : String(err),
        };
      }

      try {
        const latest = await call('getLatestLedger');
        const sequence =
          typeof latest.sequence === 'number' && Number.isFinite(latest.sequence)
            ? latest.sequence
            : null;
        if (sequence !== null) {
          return { latestLedger: sequence, oldestLedger: null, source: 'getLatestLedger' };
        }
      } catch (err) {
        return {
          latestLedger: null,
          oldestLedger: null,
          source: 'unavailable',
          error: err instanceof Error ? err.message : String(err),
        };
      }

      return {
        latestLedger: null,
        oldestLedger: null,
        source: 'unavailable',
        error: 'RPC did not return latestLedger',
      };
    },
  };
}

export async function collectStatus(deps: StatusDeps): Promise<StatusReport> {
  const nowMs = (deps.now ?? Date.now)();
  const staleAfterMs = deps.staleAfterMs ?? getStaleAfterMs();
  const eventWindowLedgers =
    deps.eventWindowLedgers ??
    positiveIntEnv(process.env.INDEXER_EVENT_WINDOW_LEDGERS, DEFAULT_EVENT_WINDOW_LEDGERS);
  const executableRefreshIntervalMs =
    deps.executableRefreshIntervalMs ??
    positiveIntEnv(process.env.INDEXER_EXECUTABLE_REFRESH_MS, DEFAULT_EXECUTABLE_REFRESH_MS);
  const overdueCutoff = new Date(nowMs - executableRefreshIntervalMs);

  const [heartbeats, cursors, walletsWaitingScan, overdueWasmChecks, rpcHealth] = await Promise.all(
    [
      deps.store.indexerHeartbeat.findMany(),
      deps.store.indexerCursor.findMany(),
      deps.store.wallet.count({ where: { indexRequestedAt: { not: null } } }),
      deps.store.contract.count({
        where: {
          OR: [{ wasmHashCheckedAt: null }, { wasmHashCheckedAt: { lt: overdueCutoff } }],
        },
      }),
      deps.rpc.getHealth(),
    ],
  );

  const latestLedger = rpcHealth.latestLedger;
  let oldestLedger: number | null = rpcHealth.oldestLedger;
  let oldestLedgerSource: StatusReport['rpc']['oldestLedgerSource'] =
    oldestLedger !== null ? 'rpc' : 'unavailable';
  if (oldestLedger === null && latestLedger !== null) {
    oldestLedger = Math.max(1, latestLedger - eventWindowLedgers);
    oldestLedgerSource = 'configured_window';
  }

  const workers: WorkerStatus[] = [...heartbeats]
    .sort((a, b) => a.worker.localeCompare(b.worker))
    .map((row) => {
      const { instance } = parseInstance(row.worker);
      const failing = isWorkerFailing(row);
      const isTick = isTickWorker(row.worker);
      const ageMs = row.lastSuccessAt ? Math.max(0, nowMs - row.lastSuccessAt.getTime()) : null;
      const stale = isTick
        ? !row.lastSuccessAt || (ageMs !== null && ageMs > staleAfterMs)
        : undefined;
      return {
        worker: row.worker,
        instance,
        lastSuccessAt: row.lastSuccessAt ? row.lastSuccessAt.toISOString() : null,
        lastFailureAt: row.lastFailureAt ? row.lastFailureAt.toISOString() : null,
        lastError: row.lastError,
        failing,
        ...(isTick ? { stale, ageMs } : {}),
      };
    });

  const cursorStatuses: CursorStatus[] = [...cursors]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((row) => {
      const { instance } = parseInstance(row.id);
      const lagLedgers = latestLedger !== null ? Math.max(0, latestLedger - row.lastLedger) : null;
      const isEventCursor = isEventCursorId(row.id);
      const inRetention =
        oldestLedger !== null && row.lastLedger > 0 ? row.lastLedger >= oldestLedger : null;
      const outsideRetention = isEventCursor && inRetention === false;
      return {
        id: row.id,
        instance,
        lastLedger: row.lastLedger,
        updatedAt: row.updatedAt.toISOString(),
        lagLedgers,
        inRetention,
        isEventCursor,
        outsideRetention,
      };
    });

  const instanceNames = new Set<string>();
  for (const w of workers) instanceNames.add(w.instance);
  for (const c of cursorStatuses) instanceNames.add(c.instance);
  if (instanceNames.size === 0) instanceNames.add('default');

  const instances: InstanceStatus[] = [...instanceNames].sort().map((instance) => ({
    instance,
    workers: workers.filter((w) => w.instance === instance),
    cursors: cursorStatuses.filter((c) => c.instance === instance),
  }));

  const hasCursorOutsideRetention = cursorStatuses.some((c) => c.outsideRetention);
  const hasFailingWorker = workers.some((w) => w.failing);
  const tickWorkers = workers.filter((w) => isTickWorker(w.worker));
  const hasStaleTick = tickWorkers.length === 0 || tickWorkers.some((w) => w.stale);

  let exitCode: StatusReport['exitCode'] = 0;
  let status: StatusReport['status'] = 'healthy';
  if (hasCursorOutsideRetention) {
    exitCode = 3;
    status = 'cursor_out_of_retention';
  } else if (hasFailingWorker) {
    exitCode = 2;
    status = 'failing';
  } else if (hasStaleTick) {
    exitCode = 1;
    status = 'stale';
  }

  return {
    exitCode,
    status,
    checkedAt: new Date(nowMs).toISOString(),
    staleAfterMs,
    eventWindowLedgers,
    executableRefreshIntervalMs,
    rpc: {
      latestLedger,
      oldestLedger,
      oldestLedgerSource,
      source: rpcHealth.source,
      ...(rpcHealth.error ? { error: rpcHealth.error } : {}),
    },
    queues: {
      walletsWaitingScan,
      overdueWasmChecks,
    },
    workers,
    cursors: cursorStatuses,
    instances,
  };
}

export function formatStatusReport(report: StatusReport): string {
  const lines: string[] = [];
  lines.push(`Indexer status: ${report.status} (exit ${report.exitCode})`);
  lines.push(`Checked at: ${report.checkedAt}`);
  lines.push(
    `RPC tip: ${report.rpc.latestLedger ?? 'unknown'} | oldest retained: ${
      report.rpc.oldestLedger ?? 'unknown'
    } (${report.rpc.oldestLedgerSource})${report.rpc.error ? ` | error: ${report.rpc.error}` : ''}`,
  );
  lines.push(
    `Queues: ${report.queues.walletsWaitingScan} wallet(s) waiting scan | ${report.queues.overdueWasmChecks} contract(s) overdue WASM check`,
  );

  for (const inst of report.instances) {
    lines.push('');
    lines.push(report.instances.length > 1 ? `=== Instance: ${inst.instance} ===` : 'Workers:');
    if (report.instances.length > 1) lines.push('Workers:');
    if (inst.workers.length === 0) {
      lines.push('  (none)');
    } else {
      for (const w of inst.workers) {
        const flags: string[] = [];
        if (w.failing) flags.push('failing');
        if (w.stale) flags.push('stale');
        const badge = flags.length > 0 ? ` [${flags.join(', ')}]` : ' [ok]';
        lines.push(
          `  ${w.worker}${badge}  lastSuccess=${w.lastSuccessAt ?? 'never'}  lastFailure=${
            w.lastFailureAt ?? 'never'
          }${w.lastError ? `  lastError=${JSON.stringify(w.lastError)}` : ''}`,
        );
      }
    }

    lines.push('Cursors:');
    if (inst.cursors.length === 0) {
      lines.push('  (none)');
    } else {
      for (const c of inst.cursors) {
        const lag = c.lagLedgers !== null ? `${c.lagLedgers} behind` : 'lag unknown';
        const retention =
          c.inRetention === null
            ? 'retention unknown'
            : c.inRetention
              ? 'in retention'
              : 'OUTSIDE RETENTION';
        lines.push(`  ${c.id}  ledger=${c.lastLedger}  ${lag}  (${retention})`);
      }
    }
  }

  return lines.join('\n');
}

export async function runStatusCli(argv: string[], deps: StatusDeps): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE_TEXT);
    return 0;
  }
  const asJson = argv.includes('--json');
  const report = await collectStatus(deps);
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatStatusReport(report));
  }
  return report.exitCode;
}

if (process.argv[1]?.endsWith('status.ts') || process.argv[1]?.endsWith('status.js')) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE_TEXT);
    process.exit(0);
  }
  const rpcUrl = process.env.INDEXER_RPC_URL ?? 'https://soroban-testnet.stellar.org';
  import('@signet/db')
    .then(async ({ prisma }) => {
      try {
        const exitCode = await runStatusCli(args, {
          store: prisma as unknown as StatusStore,
          rpc: createHttpStatusRpc(rpcUrl),
        });
        await prisma.$disconnect();
        process.exit(exitCode);
      } catch (err) {
        await prisma.$disconnect().catch(() => {});
        throw err;
      }
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
