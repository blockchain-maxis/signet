import os from 'node:os';
import path from 'node:path';
import { Keypair, StrKey, type FeeBumpTransaction, type Transaction } from '@stellar/stellar-sdk';
import { isValidHandle, normalizeNetwork, type Network } from '@signet/types';
import { assertNetworkUrls } from './network-guard.js';
import { DEFAULT_MAX_ARCHIVE_BYTES } from './source/archive.js';

/**
 * The verifier's configuration, read once at startup.
 *
 * It talks to two networks. It reads a contract's wasm from the network the
 * contract lives on (the source network, mainnet for the demo) and submits
 * `attest` to the attestation registry on the registry network (testnet). The
 * wasm hash is the same on both. Mainnet has no public SDF RPC host, so a
 * mainnet source RPC URL must be given explicitly.
 */

/**
 * Signs with the verifier's key without exposing it. The `Keypair` lives in a
 * closure, so neither `JSON.stringify(config)` nor the logger can print it.
 */
export interface VerifierSigner {
  readonly publicKey: string;
  /** Signs a transaction in place (`tx.sign(keypair)`). */
  signTransaction(tx: Transaction | FeeBumpTransaction): void;
  /** A raw ed25519 signature over `data`. */
  sign(data: Buffer): Buffer;
}

export interface VerifierConfig {
  /** Where contracts and their wasm are read. */
  sourceNetwork: Network;
  sourceRpcUrl: string;
  /** Where the attestation registry lives and `attest` is submitted. */
  registryNetwork: Network;
  registryRpcUrl: string;
  /** Attestation registry `C…` id; empty means dry-run. */
  attestationRegistryId: string;
  /** The verifier's public key, or null without `VERIFIER_SECRET_KEY`. */
  publicKey: string | null;
  /** Null without `VERIFIER_SECRET_KEY`. */
  signer: VerifierSigner | null;
  /** The handle the verifier attests as; empty when unset. */
  handle: string;
  concurrency: number;
  rebuildTimeoutMs: number;
  workDir: string;
  /** Source archives by hash, `<sha256>.tar.gz` or `.tar` (#1149). */
  archiveDir: string;
  /** Largest source archive downloaded. */
  maxArchiveBytes: number;
  logLevel: LogLevel;
  /** `VERIFIER_SUBMIT_TOKEN`; null turns `POST /submissions` off. */
  submitToken: string | null;
  /** `VERIFIER_DATABASE_URL`; null selects the in-memory job store (#1159). */
  databaseUrl: string | null;
  /**
   * `VERIFIER_INDEXER_FEED_MS`: how often to scan indexed contracts (#1159).
   * Defaults to 10 minutes when `VERIFIER_DATABASE_URL` is set; null (off)
   * when `VERIFIER_DATABASE_URL` is unset or `VERIFIER_INDEXER_FEED_MS=0`.
   */
  indexerFeedIntervalMs: number | null;
  /**
   * True when nothing will be submitted: `VERIFIER_DRY_RUN=true`, or no
   * secret, or no registry id.
   */
  dryRun: boolean;
}

type Env = Record<string, string | undefined>;
type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];
const TESTNET_RPC_URL = 'https://soroban-testnet.stellar.org';

function fail(message: string): never {
  throw new Error(`[verifier] ${message}`);
}

/** An env value, with an empty string treated as unset (a blank line in `.env`). */
function read(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

interface IntEnvBounds {
  min: number;
  max?: number;
}

function intEnv(env: Env, name: string, defaultValue: number, { min, max }: IntEnvBounds): number {
  const rawValue = read(env, name);
  if (rawValue === undefined) return defaultValue;

  const value = Number(rawValue);
  if (!Number.isInteger(value) || value < min || (max !== undefined && value > max)) {
    const range = max === undefined ? `at least ${min}` : `between ${min} and ${max}`;
    fail(`Invalid ${name}: "${rawValue}". Expected an integer ${range}.`);
  }

  return value;
}

function networkEnv(env: Env, name: string): Network {
  const raw = read(env, name) ?? 'testnet';
  try {
    return normalizeNetwork(raw);
  } catch {
    return fail(
      `Invalid ${name}: "${raw}". Expected one of: testnet, mainnet, futurenet, local (or aliases: public, pubnet)`,
    );
  }
}

function booleanEnv(env: Env, name: string): boolean {
  const raw = read(env, name);
  if (raw === undefined || raw === 'false') return false;
  if (raw === 'true') return true;
  return fail(`Invalid ${name}: "${raw}". Expected true or false.`);
}

/** Builds the signer. A bad secret throws without echoing any part of it. */
function signerFrom(secret: string): VerifierSigner {
  let keypair: Keypair;
  try {
    keypair = Keypair.fromSecret(secret);
  } catch {
    // `Keypair.fromSecret` says only "invalid version byte" or "invalid
    // checksum"; name the setting instead, and never repeat the value.
    return fail('VERIFIER_SECRET_KEY is not a valid Stellar secret key (expected an S… StrKey)');
  }
  const publicKey = keypair.publicKey();
  return Object.freeze({
    publicKey,
    signTransaction: (tx: Transaction | FeeBumpTransaction) => tx.sign(keypair),
    sign: (data: Buffer) => keypair.sign(data),
    // Explicit, so a serialized config shows which key without any secret.
    toJSON: () => ({ publicKey }),
  });
}

export function loadConfig(env: Env = process.env): VerifierConfig {
  const sourceNetwork = networkEnv(env, 'VERIFIER_SOURCE_NETWORK');
  const sourceRpcFromEnv = read(env, 'VERIFIER_SOURCE_RPC_URL');
  if (sourceNetwork === 'mainnet' && !sourceRpcFromEnv) {
    fail(
      'VERIFIER_SOURCE_RPC_URL is required when VERIFIER_SOURCE_NETWORK is mainnet: mainnet has no public SDF RPC host',
    );
  }
  const sourceRpcUrl = sourceRpcFromEnv ?? TESTNET_RPC_URL;

  const registryNetwork = networkEnv(env, 'VERIFIER_REGISTRY_NETWORK');
  const registryRpcUrl = read(env, 'VERIFIER_REGISTRY_RPC_URL') ?? TESTNET_RPC_URL;

  // Each network against its own RPC: reading wasm from the wrong chain gives a
  // wrong verdict, and submitting to the wrong one spends real fees.
  assertNetworkUrls(
    sourceNetwork,
    [{ label: 'VERIFIER_SOURCE_RPC_URL', url: sourceRpcUrl }],
    'VERIFIER_SOURCE_NETWORK',
  );
  assertNetworkUrls(
    registryNetwork,
    [{ label: 'VERIFIER_REGISTRY_RPC_URL', url: registryRpcUrl }],
    'VERIFIER_REGISTRY_NETWORK',
  );

  const attestationRegistryId = read(env, 'ATTESTATION_REGISTRY_ID') ?? '';
  if (attestationRegistryId && !StrKey.isValidContract(attestationRegistryId)) {
    fail(
      `Invalid ATTESTATION_REGISTRY_ID: "${attestationRegistryId}". Expected a contract id (C…).`,
    );
  }

  const secret = read(env, 'VERIFIER_SECRET_KEY');
  const signer = secret ? signerFrom(secret) : null;

  const handle = read(env, 'VERIFIER_HANDLE') ?? '';
  if (handle && !isValidHandle(handle)) {
    fail(`Invalid VERIFIER_HANDLE: "${handle}". Expected 1-32 of a-z, 0-9, _ and -.`);
  }

  const logLevel = (read(env, 'VERIFIER_LOG_LEVEL') ?? 'info') as LogLevel;
  if (!LOG_LEVELS.includes(logLevel)) {
    fail(`Invalid VERIFIER_LOG_LEVEL: "${logLevel}". Expected one of: ${LOG_LEVELS.join(', ')}.`);
  }

  // Never echoed: the message names the variable, not the value.
  const submitToken = read(env, 'VERIFIER_SUBMIT_TOKEN') ?? null;
  if (submitToken !== null && submitToken.length < 32) {
    fail('VERIFIER_SUBMIT_TOKEN is too short: use at least 32 random characters.');
  }

  const databaseUrl = read(env, 'VERIFIER_DATABASE_URL') ?? null;
  const rawFeedMs = read(env, 'VERIFIER_INDEXER_FEED_MS');
  let indexerFeedIntervalMs: number | null = null;
  if (rawFeedMs !== undefined) {
    const parsed = Number(rawFeedMs);
    if (!Number.isInteger(parsed) || parsed < 0) {
      fail(`Invalid VERIFIER_INDEXER_FEED_MS: "${rawFeedMs}". Expected an integer >= 0.`);
    }
    indexerFeedIntervalMs = parsed === 0 ? null : parsed;
  } else if (databaseUrl !== null) {
    indexerFeedIntervalMs = 600_000;
  }

  const workDir = read(env, 'VERIFIER_WORK_DIR') ?? path.join(os.tmpdir(), 'signet-verifier');

  return {
    sourceNetwork,
    sourceRpcUrl,
    registryNetwork,
    registryRpcUrl,
    attestationRegistryId,
    publicKey: signer?.publicKey ?? null,
    signer,
    handle,
    concurrency: intEnv(env, 'VERIFIER_CONCURRENCY', 1, { min: 1, max: 8 }),
    rebuildTimeoutMs: intEnv(env, 'VERIFIER_REBUILD_TIMEOUT_MS', 900_000, { min: 60_000 }),
    workDir,
    archiveDir: read(env, 'VERIFIER_ARCHIVE_DIR') ?? path.join(workDir, 'archives'),
    maxArchiveBytes: intEnv(env, 'VERIFIER_MAX_ARCHIVE_BYTES', DEFAULT_MAX_ARCHIVE_BYTES, {
      min: 1,
    }),
    logLevel,
    submitToken,
    databaseUrl,
    indexerFeedIntervalMs,
    dryRun: booleanEnv(env, 'VERIFIER_DRY_RUN') || !signer || !attestationRegistryId,
  };
}
