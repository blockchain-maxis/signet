import { normalizeNetwork, type Network } from '@signet/types';
import { assertNetworkUrls } from './network-guard.js';

export interface IndexerConfig {
  databaseUrl: string;
  network: Network;
  horizonUrl: string;
  rpcUrl: string;
  tickIntervalMs: number;
  logLevel: string;
  /** Run one tick and exit (default: false). */
  runOnce: boolean;
  /** Identity Registry contract id (C…). Empty until the contract is deployed. */
  registryContractId: string;
  /** Attestation registry contract id (C…). Empty turns the verification worker off. */
  attestationRegistryId: string;
  /**
   * On first run (no cursor), how many ledgers back to begin reading events.
   * Default is deliberately inside the public RPC's observed practical span
   * for `getEvents` — see apps/web/lib/directory.ts's EVENT_WINDOW_LEDGERS
   * comment for how that boundary was found, and why exceeding it doesn't
   * error, it just silently returns nothing.
   */
  eventWindowLedgers: number;
  /** Operations and invocation gap retention in days (default: 90; 0 to retain indefinitely). */
  operationsRetentionDays: number;
  /** ContractSnapshot retention in days (default: 30; 0 to retain indefinitely). */
  snapshotsRetentionDays: number;
  /** Days of `ContractUsageDaily` to keep; 0 keeps them all (#1235). */
  usageRetentionDays: number;
  /** Whether to capture per-contract invocations (default: true). */
  captureInvocations: boolean;
  /** Maximum contract invocations retained per contract (default: 1000; 0 to retain indefinitely). */
  invocationsMaxPerContract: number;
  /** Interval in ms between background pruning passes (default: 3600000 = 1 hour). */
  pruneIntervalMs: number;
  /** Interval in ms between executable refresh passes (default: 21600000 = 6 hours). */
  executableRefreshIntervalMs: number;
  /** Port for `/metrics` and `/healthz`; null (the default) leaves the endpoint off. 0 picks a free port. */
  metricsPort: number | null;
  /** Address the metrics endpoint binds to (default: 127.0.0.1). */
  metricsHost: string;
  /**
   * `/healthz` answers 503 once no tick has finished for this long (default:
   * 120000). The Dockerfile HEALTHCHECK reads the same variable.
   */
  livenessMaxAgeMs: number;
}

interface IntEnvBounds {
  min: number;
  max?: number;
}

function intEnv(name: string, defaultValue: number, { min, max }: IntEnvBounds): number {
  const rawValue = process.env[name];
  if (rawValue === undefined) return defaultValue;

  const value = Number(rawValue);
  if (!Number.isInteger(value) || value < min || (max !== undefined && value > max)) {
    const range = max === undefined ? `at least ${min}` : `between ${min} and ${max}`;
    throw new Error(`[indexer] Invalid ${name}: "${rawValue}". Expected an integer ${range}.`);
  }

  return value;
}

export function loadConfig(): IndexerConfig {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('[indexer] DATABASE_URL is required');

  const rawNetwork = process.env.INDEXER_NETWORK ?? 'testnet';
  let network: Network;
  try {
    network = normalizeNetwork(rawNetwork);
  } catch {
    throw new Error(
      `[indexer] Invalid INDEXER_NETWORK: "${rawNetwork}". Expected one of: testnet, mainnet, futurenet, local (or aliases: public, pubnet)`,
    );
  }

  const horizonUrl = process.env.INDEXER_HORIZON_URL ?? 'https://horizon-testnet.stellar.org';
  const rpcUrl = process.env.INDEXER_RPC_URL ?? 'https://soroban-testnet.stellar.org';

  // Fail fast if the network and endpoints disagree (e.g. INDEXER_NETWORK flipped
  // to mainnet but INDEXER_RPC_URL/INDEXER_HORIZON_URL left at their testnet
  // defaults) — otherwise the indexer silently reads the wrong chain.
  assertNetworkUrls(network, [
    { label: 'INDEXER_RPC_URL', url: rpcUrl },
    { label: 'INDEXER_HORIZON_URL', url: horizonUrl },
  ]);

  return {
    databaseUrl,
    network,
    horizonUrl,
    rpcUrl,
    tickIntervalMs: intEnv('INDEXER_TICK_INTERVAL_MS', 30_000, { min: 1_000 }),
    logLevel: process.env.INDEXER_LOG_LEVEL ?? 'info',
    runOnce: process.env.INDEXER_RUN_ONCE === 'true',
    registryContractId:
      process.env.INDEXER_REGISTRY_CONTRACT_ID ??
      process.env.NEXT_PUBLIC_IDENTITY_REGISTRY_ID ??
      '',
    attestationRegistryId:
      process.env.INDEXER_ATTESTATION_REGISTRY_ID || process.env.ATTESTATION_REGISTRY_ID || '',
    eventWindowLedgers: intEnv('INDEXER_EVENT_WINDOW_LEDGERS', 8_000, { min: 1 }),
    operationsRetentionDays: intEnv('INDEXER_OPERATIONS_RETENTION_DAYS', 90, { min: 0 }),
    snapshotsRetentionDays: intEnv('INDEXER_SNAPSHOTS_RETENTION_DAYS', 30, { min: 0 }),
    usageRetentionDays: intEnv('INDEXER_USAGE_RETENTION_DAYS', 0, { min: 0 }),
    captureInvocations: process.env.INDEXER_CAPTURE_INVOCATIONS !== 'false',
    invocationsMaxPerContract: intEnv('INDEXER_INVOCATIONS_MAX_PER_CONTRACT', 1_000, { min: 0 }),
    pruneIntervalMs: intEnv('INDEXER_PRUNE_INTERVAL_MS', 3_600_000, { min: 60_000 }),
    executableRefreshIntervalMs: intEnv('INDEXER_EXECUTABLE_REFRESH_MS', 21_600_000, {
      min: 60_000,
    }),
    // Unset or empty: off. intEnv would read "" as 0, which here means a random port.
    metricsPort: process.env.INDEXER_METRICS_PORT
      ? intEnv('INDEXER_METRICS_PORT', 0, { min: 0, max: 65_535 })
      : null,
    metricsHost: process.env.INDEXER_METRICS_HOST || '127.0.0.1',
    livenessMaxAgeMs: intEnv('INDEXER_LIVENESS_MAX_AGE_MS', 120_000, { min: 1_000 }),
  };
}
