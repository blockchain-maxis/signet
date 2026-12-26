import test from 'node:test';
import assert from 'node:assert/strict';
import { NO_ACTIVITY, type EvidenceDeps } from '../api/v1/evidence.ts';
import { loadEvidence } from './loader.ts';
import { buildEvidenceView } from './rows.ts';

const CONTRACT = `C${'A'.repeat(55)}`;
const WALLET = `G${'B'.repeat(55)}`;
const headers = new Headers();
const limit = async () => null;

function evidence(over: Partial<EvidenceDeps> = {}): () => EvidenceDeps {
  return () => ({
    network: 'testnet',
    now: () => new Date('2026-12-20T00:00:00Z'),
    resolveHandle: async () => ({ wallets: [{ address: WALLET, source: 'cli' }] }),
    loadContract: async () => ({
      deployedByApplicant: 'yes',
      attribution: { wallet: WALLET, method: 'indexer' },
      deployer: { address: WALLET, factoryCreated: false },
      verification: { status: 'verified', signedCount: 2 },
      activity: {
        invocations30d: 12,
        distinctCallers30d: 3,
        lastActivity: null,
        countedSince: '2026-01-01T00:00:00Z',
        totalIsFloor: false,
        source: 'db',
      },
    }),
    ...over,
  });
}

test('a found handle becomes one row of facts per contract', async () => {
  const outcome = await loadEvidence('ada', [CONTRACT], headers, { evidence: evidence(), limit });
  const view = buildEvidenceView(outcome);
  assert.equal(view.kind, 'rows');
  const [row] = view.kind === 'rows' ? view.rows : [];
  assert.match(row!.deployed, /^Deployed by a wallet bound to @ada/);
  assert.equal(row!.verification.text, 'Source rebuilt and matched. 2 signed results on record.');
  // Counted since January, so the whole window is covered.
  assert.equal(row!.activity, '3 distinct callers and 12 invocations in the last 30 days.');
});

test('a contract that cannot be read is unknown, not "not deployed"', async () => {
  const failing = evidence({
    loadContract: async () => {
      throw new Error('rpc down');
    },
  });
  const outcome = await loadEvidence('ada', [CONTRACT], headers, { evidence: failing, limit });
  assert.equal(outcome.kind, 'found');
  const [contract] = outcome.kind === 'found' ? outcome.contracts : [];
  assert.equal(contract!.deployedByApplicant, 'unknown');
  assert.equal(contract!.activity.source, NO_ACTIVITY.source);
});

test('unbound, failed and rate-limited lookups are told apart', async () => {
  const load = (deps: Parameters<typeof loadEvidence>[3]) =>
    loadEvidence('ada', [CONTRACT], headers, { limit, ...deps });

  assert.deepEqual(await load({ evidence: evidence({ resolveHandle: async () => null }) }), {
    kind: 'unknown-handle',
    handle: 'ada',
  });
  const down = async () => {
    throw new Error('db down');
  };
  assert.deepEqual(await load({ evidence: evidence({ resolveHandle: down }) }), {
    kind: 'unavailable',
  });
  assert.deepEqual(await load({ limit: async () => ({ retryAfter: 40 }) }), {
    kind: 'rate-limited',
    retryAfterSeconds: 40,
  });
});
