import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import type { AttestationSource, SourceRecord } from './source.ts';
import { getVerification, type VerificationResponse } from './verify.ts';

const options = { seed: 1_187_945, numRuns: 200 };
const HASH = 'a'.repeat(64);
const epoch = Date.UTC(2026, 11, 1);

/** Reason codes with their slug, a sample of the #1129 table that crosses every range. */
const REASONS = new Map([
  [101, 'source_unavailable'],
  [103, 'internal_error'],
  [201, 'sep58_metadata_missing'],
  [205, 'rebuild_hash_mismatch'],
  [301, 'sep55_attestation_not_found'],
  [402, 'oob_rebuild_hash_mismatch'],
  [501, 'upgrade_call_failed'],
]);

const FAILURES = {
  timeout: 'timeout',
  throws: 'unavailable',
  malformed: 'invalid_response',
} as const;
type Failure = keyof typeof FAILURES;

interface SourcePlan {
  id: string;
  kind: AttestationSource['kind'];
  records: SourceRecord[];
  failure: Failure | null;
  /** Sources answer in ascending order of this number. */
  delay: number;
}

const outcome = (method: SourceRecord['method']) => {
  const clean = method === 'UpgradeCheck' ? 'Passed' : 'Verified';
  const failures: SourceRecord['result'][] =
    method === 'UpgradeCheck' ? ['Failed', 'Error'] : ['Mismatch', 'Unreproducible', 'Error'];
  return fc.oneof(
    fc.constant<Pick<SourceRecord, 'result' | 'reasonCode'>>({ result: clean, reasonCode: 0 }),
    fc.record({
      result: fc.constantFrom(...failures),
      reasonCode: fc.constantFrom(...REASONS.keys()),
    }),
  );
};

const METHODS = ['Sep58Rebuild', 'Sep55Attestation', 'OutOfBand', 'UpgradeCheck'] as const;

/** Up to `max` verifiers, each with at most one record per method. */
const recordsFor = (prefix: string, signed: boolean, max: number) =>
  fc
    .array(
      fc.tuple(
        ...METHODS.map((method) =>
          fc.option(fc.record({ out: outcome(method), at: fc.nat({ max: 5_000 }) })),
        ),
      ),
      { maxLength: max },
    )
    .map((verifiers) =>
      verifiers.flatMap((slots, v) =>
        slots.flatMap((slot, m): SourceRecord[] => {
          if (!slot) return [];
          const name = `${prefix}${v}`;
          return [
            {
              verifier: {
                name,
                url: null,
                handle: signed ? name : null,
                address: signed ? `G${name}` : '',
              },
              signed,
              method: METHODS[m]!,
              ...slot.out,
              sourceUri: 'github:org/repo',
              sourceSha256: null,
              buildImage: null,
              bundleHash: null,
              rebuiltHash: slot.out.result === 'Mismatch' ? 'b'.repeat(64) : null,
              processedAt: new Date(epoch + slot.at * 1_000).toISOString(),
              ledger: signed ? slot.at : null,
              tx: signed ? `tx-${name}-${m}` : null,
            },
          ];
        }),
      ),
    );

const failure = fc.option(fc.constantFrom(...(Object.keys(FAILURES) as Failure[])), { freq: 4 });
const delay = fc.nat({ max: 5 });
const chain: fc.Arbitrary<SourcePlan> = fc.record({
  id: fc.constant('registry'),
  kind: fc.constant('onchain'),
  records: recordsFor('signer', true, 16),
  failure,
  delay,
});
const reported: fc.Arbitrary<SourcePlan[]> = fc
  .array(fc.record({ records: recordsFor('reporter', false, 3), failure, delay }), { maxLength: 3 })
  .map((sources) =>
    sources.map((source, i) => ({ ...source, id: `reported-${i}`, kind: 'reported' })),
  );
const scenario = fc.tuple(chain, reported);

function toSource({ id, kind, records, failure: how, delay: wait }: SourcePlan): AttestationSource {
  return {
    id,
    kind,
    name: id,
    registry: kind === 'onchain' ? { contractId: 'CREG', network: 'testnet' } : null,
    async forWasm() {
      for (let i = 0; i < wait; i++) await new Promise((resolve) => setImmediate(resolve));
      if (how === 'timeout') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      if (how === 'throws') throw new Error('https://source.example/secret failed');
      if (how === 'malformed') return { nope: true } as unknown as SourceRecord[];
      return records;
    },
  };
}

async function verify(plans: SourcePlan[]): Promise<{ ok: boolean; data: VerificationResponse }> {
  return getVerification(HASH, { sources: plans.map(toSource) });
}

/** The signed records the fold gets to see: none when the registry did not answer. */
const signedRecords = (registry: SourcePlan) => (registry.failure ? [] : registry.records);
const signedVerdicts = (registry: SourcePlan) =>
  signedRecords(registry).filter((record) => record.method !== 'UpgradeCheck');

function property(name: string, check: (registry: SourcePlan, others: SourcePlan[]) => unknown) {
  test(name, () =>
    fc.assert(
      fc.asyncProperty(scenario, async ([registry, others]) => {
        await check(registry, others);
      }),
      options,
    ),
  );
}

property('verified needs a signed Verified and no signed Mismatch', async (registry, others) => {
  const { data } = await verify([registry, ...others]);
  const results = signedVerdicts(registry).map((record) => record.result);
  assert.equal(
    data.status === 'verified',
    results.includes('Verified') && !results.includes('Mismatch'),
  );
});

property('any signed Mismatch gives mismatched', async (registry, others) => {
  const { data } = await verify([registry, ...others]);
  const mismatch = signedVerdicts(registry).some((record) => record.result === 'Mismatch');
  assert.equal(data.status === 'mismatched', mismatch);
});

property('reported results never change the status', async (registry, others) => {
  const [alone, together] = await Promise.all([verify([registry]), verify([registry, ...others])]);
  assert.equal(together.data.status, alone.data.status);
});

property('every failed source is listed as failed and as queried', async (registry, others) => {
  const plans = [registry, ...others];
  const { data } = await verify(plans);
  assert.deepEqual(
    data.queriedVerifiers.map((source) => source.id),
    plans.map((plan) => plan.id),
  );
  const failed = new Map(data.failedVerifiers.map((source) => [source.id, source.reason]));
  assert.equal(failed.size, data.failedVerifiers.length);
  assert.deepEqual(
    failed,
    new Map(plans.flatMap((plan) => (plan.failure ? [[plan.id, FAILURES[plan.failure]]] : []))),
  );
});

property('every signed reason appears once, as its slug', async (registry, others) => {
  const { data } = await verify([registry, ...others]);
  assert.equal(new Set(data.unverifiedReasons).size, data.unverifiedReasons.length);
  for (const { reasonCode } of signedRecords(registry)) {
    if (reasonCode === 0) continue;
    const slug = REASONS.get(reasonCode)!;
    assert.ok(data.unverifiedReasons.includes(slug), `${slug} is missing`);
  }
});

property('upgrade checks stay out of the attestations', async (registry, others) => {
  const { data } = await verify([registry, ...others]);
  assert.ok(data.attestations.every((item) => item.method !== 'UpgradeCheck'));
  const expected = [registry, ...others]
    .filter((plan) => !plan.failure)
    .flatMap((plan) => plan.records.filter((record) => record.method === 'UpgradeCheck'));
  assert.equal(data.upgradeChecks.length, expected.length);
});

property('the answer does not depend on which source answers first', async (registry, others) => {
  const plans = [registry, ...others];
  const reversed = plans.map((plan, i) => ({ ...plan, delay: plans.length - i }));
  const inOrder = plans.map((plan, i) => ({ ...plan, delay: i }));
  assert.deepEqual(await verify(reversed), await verify(inOrder));
});

property('a registry failure is always a 503', async (registry, others) => {
  const result = await getVerification(HASH, { sources: [registry, ...others].map(toSource) });
  assert.equal(result.ok, registry.failure === null);
  if (!result.ok) assert.equal(result.status, 503);
});
