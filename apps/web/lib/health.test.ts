import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { nativeToScVal, type Transaction } from '@stellar/stellar-sdk';
import type { SimulatingServer } from './server/registry-read.ts';
import {
  CHECK_TIMEOUT_MS,
  checkAttestationRegistry,
  checkIndexer,
  checkRegistry,
  collectHealth,
  overallStatus,
  pairingStatus,
  type CheckStatus,
} from './health.ts';

// Structurally valid, never deployed: every test injects a stub server rather
// than reaching an RPC endpoint.
const CONTRACT_ID = 'CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR';

function configureRegistry(): void {
  process.env.NEXT_PUBLIC_IDENTITY_REGISTRY_ID = CONTRACT_ID;
}

afterEach(() => {
  delete process.env.NEXT_PUBLIC_IDENTITY_REGISTRY_ID;
});

/** Stub server answering a `count` simulation with `value`. */
function countingServer(value: number): SimulatingServer {
  return {
    async simulateTransaction() {
      return { result: { retval: nativeToScVal(value, { type: 'u32' }) } };
    },
  };
}

/** Stub server standing in for an unreachable RPC endpoint. */
function unreachableServer(): SimulatingServer {
  return {
    async simulateTransaction(): Promise<Transaction> {
      throw new Error('connect ECONNREFUSED');
    },
  };
}

/** Stub server that never answers — an RPC that accepts and then hangs. */
function hangingServer(): SimulatingServer {
  return {
    simulateTransaction() {
      return new Promise<never>(() => {});
    },
  };
}

const probe = (value: CheckStatus) => async () => value;

// ── registry check ────────────────────────────────────────────────────────

test('registry is skipped when no contract id is configured', async () => {
  // Not "up": a preview with no registry is not a healthy registry, it is a
  // deployment that does not have one.
  assert.equal(await checkRegistry(), 'skipped');
});

test('registry is up when the count view call answers', async () => {
  configureRegistry();
  assert.equal(await checkRegistry({ server: countingServer(7) }), 'up');
});

test('a registry with zero bindings is still up', async () => {
  configureRegistry();
  assert.equal(await checkRegistry({ server: countingServer(0) }), 'up');
});

test('registry is down when the RPC endpoint is unreachable', async () => {
  configureRegistry();
  assert.equal(await checkRegistry({ server: unreachableServer() }), 'down');
});

test('registry is down when the RPC hangs rather than hanging the probe', async () => {
  configureRegistry();
  const started = Date.now();
  assert.equal(await checkRegistry({ server: hangingServer() }), 'down');
  assert.ok(
    Date.now() - started < CHECK_TIMEOUT_MS * 2,
    'the check must time out rather than wait on the RPC',
  );
});

// ── report assembly ───────────────────────────────────────────────────────

test('a down registry degrades the probe even with the database up', async () => {
  // The regression this whole check exists for: the claim flow, /handles and
  // chain-backed profiles are all down, and the old probe said "ok".
  const report = await collectHealth({
    db: probe('up'),
    registry: probe('down'),
    nonceStore: async () => 'up',
    rateLimitStore: async () => 'up',
  });
  assert.equal(report.status, 'degraded');
  assert.deepEqual(report.checks, {
    db: 'up',
    registry: 'down',
    attestationRegistry: 'skipped',
    nonceStore: 'up',
    rateLimitStore: 'up',
    // A binding is written on-chain and served from the database, so a down
    // registry takes pairing with it.
    pairing: 'down',
  });
});

test('a down database still degrades the probe', async () => {
  const report = await collectHealth({ db: probe('down'), registry: probe('up') });
  assert.equal(report.status, 'degraded');
});

test('checks are reported separately so the failing dependency is identifiable', async () => {
  const report = await collectHealth({ db: probe('down'), registry: probe('down') });
  assert.equal(report.checks.db, 'down');
  assert.equal(report.checks.registry, 'down');
});

test('skipped dependencies do not degrade the probe', async () => {
  const report = await collectHealth({ db: probe('skipped'), registry: probe('skipped') });
  assert.equal(report.status, 'ok');
});

test('the report keeps its existing shape', async () => {
  const report = await collectHealth({ db: probe('up'), registry: probe('up') });
  assert.equal(report.status, 'ok');
  assert.equal(report.service, 'signet-web');
  assert.ok(Number.isFinite(Date.parse(report.ts)));
  assert.ok(Number.isFinite(report.uptimeSeconds));
});

test('checks run concurrently, so the probe is not the sum of its timeouts', async () => {
  const slow = (value: CheckStatus) => () =>
    new Promise<CheckStatus>((resolve) => setTimeout(() => resolve(value), 120));
  const started = Date.now();
  await collectHealth({ db: slow('up'), registry: slow('up') });
  assert.ok(Date.now() - started < 220, 'probes must not run serially');
});

const stores = { nonceStore: 'up', rateLimitStore: 'up', pairing: 'up' } as const;

test('overallStatus degrades on any down user-facing check', () => {
  assert.equal(overallStatus({ db: 'up', registry: 'up', ...stores }), 'ok');
  assert.equal(overallStatus({ db: 'skipped', registry: 'up', ...stores }), 'ok');
  assert.equal(overallStatus({ db: 'up', registry: 'down', ...stores }), 'degraded');
  assert.equal(overallStatus({ db: 'down', registry: 'skipped', ...stores }), 'degraded');
});

test('a down nonce store degrades the probe: it fails closed, so sign-in is broken', () => {
  assert.equal(
    overallStatus({
      db: 'up',
      registry: 'up',
      nonceStore: 'down',
      rateLimitStore: 'up',
      pairing: 'up',
    }),
    'degraded',
  );
});

test('a down rate-limit store is reported but does not degrade: it fails open', () => {
  assert.equal(
    overallStatus({
      db: 'up',
      registry: 'up',
      nonceStore: 'up',
      rateLimitStore: 'down',
      pairing: 'up',
    }),
    'ok',
  );
});

test('the per-instance memory fallback is visible without being an error', () => {
  assert.equal(
    overallStatus({
      db: 'up',
      registry: 'up',
      nonceStore: 'memory',
      rateLimitStore: 'memory',
      pairing: 'up',
    }),
    'ok',
  );
});

// ── pairing ───────────────────────────────────────────────────────────────

test('pairing is up only when both halves of a binding work', () => {
  assert.equal(pairingStatus('up', 'up'), 'up');
});

test('pairing is down when either the registry or the database is down', () => {
  // The claim is written and proved on-chain...
  assert.equal(pairingStatus('up', 'down'), 'down');
  // ...and the resulting binding is stored and served from Postgres, so a
  // linked wallet stops showing up on the dashboard without it.
  assert.equal(pairingStatus('down', 'up'), 'down');
  assert.equal(pairingStatus('down', 'down'), 'down');
});

test('pairing is skipped only when neither half is configured', () => {
  assert.equal(pairingStatus('skipped', 'skipped'), 'skipped');
  // One configured half is enough to mean this deployment does pairing.
  assert.equal(pairingStatus('skipped', 'up'), 'up');
  assert.equal(pairingStatus('up', 'skipped'), 'up');
  assert.equal(pairingStatus('skipped', 'down'), 'down');
});

test('a down pairing check degrades the probe', () => {
  assert.equal(
    overallStatus({
      db: 'up',
      registry: 'up',
      nonceStore: 'up',
      rateLimitStore: 'up',
      pairing: 'down',
    }),
    'degraded',
  );
});

test('the report includes pairing, derived from the checks beside it', async () => {
  const report = await collectHealth({ db: probe('up'), registry: probe('up') });
  assert.equal(report.checks.pairing, 'up');

  const withoutDb = await collectHealth({ db: probe('down'), registry: probe('up') });
  assert.equal(withoutDb.checks.pairing, 'down');
  assert.equal(withoutDb.status, 'degraded');
});

// ── indexer heartbeat ────────────────────────────────────────────────────

test('checkIndexer returns skipped when no database is configured', async () => {
  const result = await checkIndexer({ databaseUrl: '' });
  assert.deepEqual(result, { status: 'skipped', lastTickAt: null, lagSeconds: null });
});

test('checkIndexer returns down when heartbeat row is missing', async () => {
  const fakePrisma = {
    indexerHeartbeat: {
      async findMany() {
        return [];
      },
    },
  };
  const result = await checkIndexer({
    databaseUrl: 'postgresql://test@localhost/db',
    prisma: fakePrisma,
  });
  assert.deepEqual(result, { status: 'down', lastTickAt: null, lagSeconds: null });
});

test('checkIndexer returns up for a fresh heartbeat', async () => {
  const now = Date.now();
  const lastSuccessAt = new Date(now - 60_000); // 1 minute old
  const fakePrisma = {
    indexerHeartbeat: {
      async findMany() {
        return [
          {
            worker: 'tick',
            lastSuccessAt,
            lastFailureAt: null,
            lastError: null,
          },
        ];
      },
    },
  };
  const result = await checkIndexer({
    databaseUrl: 'postgresql://test@localhost/db',
    prisma: fakePrisma,
    now: () => now,
    staleAfterMs: 600_000,
  });
  assert.equal(result.status, 'up');
  assert.equal(result.lastTickAt, lastSuccessAt.toISOString());
  assert.equal(result.lagSeconds, 60);
});

test('checkIndexer returns down and degrades health for a 20 minutes old heartbeat', async () => {
  const now = Date.now();
  const lastSuccessAt = new Date(now - 20 * 60_000); // 20 minutes old
  const fakePrisma = {
    indexerHeartbeat: {
      async findMany() {
        return [
          {
            worker: 'tick',
            lastSuccessAt,
            lastFailureAt: null,
            lastError: null,
          },
        ];
      },
    },
  };
  const result = await checkIndexer({
    databaseUrl: 'postgresql://test@localhost/db',
    prisma: fakePrisma,
    now: () => now,
    staleAfterMs: 600_000, // 10 minutes threshold
  });
  assert.equal(result.status, 'down');
  assert.equal(result.lastTickAt, lastSuccessAt.toISOString());
  assert.equal(result.lagSeconds, 1200);

  const report = await collectHealth({
    db: probe('up'),
    registry: probe('up'),
    indexer: async () => result,
  });
  assert.equal(report.status, 'degraded');
  assert.equal(report.indexer?.status, 'down');
});

// ── attestation registry & verification worker (#1221) ───────────────────

test('checkAttestationRegistry is skipped when ATTESTATION_REGISTRY_ID is unset', async () => {
  assert.equal(await checkAttestationRegistry({ contractId: '' }), 'skipped');
});

test('checkAttestationRegistry is up when verifier_count simulation answers', async () => {
  const status = await checkAttestationRegistry({
    contractId: CONTRACT_ID,
    probe: async () => 3,
  });
  assert.equal(status, 'up');
});

test('checkAttestationRegistry timeout gives down and degrades health', async () => {
  const status = await checkAttestationRegistry({
    contractId: CONTRACT_ID,
    timeoutMs: 30,
    probe: () => new Promise<never>(() => {}),
  });
  assert.equal(status, 'down');

  const report = await collectHealth({
    db: probe('up'),
    registry: probe('up'),
    attestationRegistry: async () => status,
    nonceStore: async () => 'up',
    rateLimitStore: async () => 'up',
    indexer: async () => ({ status: 'up', lastTickAt: new Date().toISOString(), lagSeconds: 0 }),
  });
  assert.equal(report.status, 'degraded');
  assert.equal(report.checks.attestationRegistry, 'down');
});

test('checkIndexer reports down when verification worker heartbeat is stale', async () => {
  const now = Date.now();
  const fakePrisma = {
    indexerHeartbeat: {
      async findMany() {
        return [
          {
            worker: 'tick',
            lastSuccessAt: new Date(now - 30_000),
            lastFailureAt: null,
            lastError: null,
          },
          {
            worker: 'verification',
            lastSuccessAt: new Date(now - 20 * 60_000),
            lastFailureAt: null,
            lastError: null,
          },
        ];
      },
    },
  };
  const result = await checkIndexer({
    databaseUrl: 'postgresql://test@localhost/db',
    prisma: fakePrisma,
    now: () => now,
    staleAfterMs: 600_000,
  });
  assert.equal(result.status, 'down');
});
