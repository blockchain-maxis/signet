import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkAttestationRegistry,
  isVerificationHeartbeatStale,
} from './attestation-registry-health.ts';

test('unset ATTESTATION_REGISTRY_ID gives skipped', async () => {
  const prev = process.env.ATTESTATION_REGISTRY_ID;
  delete process.env.ATTESTATION_REGISTRY_ID;
  try {
    assert.equal(await checkAttestationRegistry({}), 'skipped');
  } finally {
    if (prev !== undefined) process.env.ATTESTATION_REGISTRY_ID = prev;
  }
});

test('probe answering gives up; timeout or error gives down', async () => {
  assert.equal(
    await checkAttestationRegistry({ contractId: 'CREG', probe: async () => 3 }),
    'up',
  );
  assert.equal(
    await checkAttestationRegistry({
      contractId: 'CREG',
      probe: async () => {
        throw new Error('timeout');
      },
    }),
    'down',
  );
});

test('stale or missing verification heartbeat is detected', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  assert.equal(isVerificationHeartbeatStale([], 600_000, now), true);
  assert.equal(
    isVerificationHeartbeatStale(
      [{ worker: 'verification', lastSuccessAt: new Date(now - 601_000) }],
      600_000,
      now,
    ),
    true,
  );
  assert.equal(
    isVerificationHeartbeatStale(
      [{ worker: 'verification', lastSuccessAt: new Date(now - 30_000) }],
      600_000,
      now,
    ),
    false,
  );
});
