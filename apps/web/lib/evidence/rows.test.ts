import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StrKey } from '@stellar/stellar-sdk';
import {
  buildEvidenceRow,
  buildEvidenceView,
  contractListMessage,
  EVIDENCE_DISCLAIMER,
  MAX_EVIDENCE_CONTRACTS,
  parseContractList,
  parseHandleInput,
  type EvidenceContract,
  type EvidenceOutcome,
} from './rows.ts';

const contractId = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const A = contractId(1);
const B = contractId(2);
const WALLET = 'GDEPLOYERPUBKEYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const OTHER = 'GOTHERDEPLOYERBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

const contract = (overrides: Partial<EvidenceContract> = {}): EvidenceContract => ({
  address: A,
  deployedByApplicant: 'yes',
  attribution: { wallet: WALLET, method: 'direct' },
  deployer: { address: WALLET },
  verification: { status: 'verified', signedCount: 2 },
  activity: {
    invocations30d: 120,
    distinctCallers30d: 14,
    countedSince: null,
    totalIsFloor: false,
    source: 'indexed',
  },
  flags: [],
  ...overrides,
});

test('contract IDs split on commas, spaces and newlines, duplicates kept once in order', () => {
  assert.deepEqual(parseContractList(` ${B}, ${A}\n${B}\t${A},,`), {
    kind: 'ok',
    contracts: [B, A],
  });
});

test('every invalid ID is reported by value', () => {
  assert.deepEqual(parseContractList(`${A} CBAD GABC ${A.slice(0, -1)}X`), {
    kind: 'invalid',
    invalid: ['CBAD', 'GABC', `${A.slice(0, -1)}X`],
  });
  assert.equal(
    contractListMessage({ kind: 'invalid', invalid: ['CBAD'] }),
    'This is not a contract ID: CBAD',
  );
  assert.equal(
    contractListMessage({ kind: 'invalid', invalid: ['CBAD', 'GABC'] }),
    'These are not contract IDs: CBAD, GABC',
  );
});

test('more than the limit is refused, and the limit matches #1172', () => {
  assert.equal(MAX_EVIDENCE_CONTRACTS, 20);
  const twenty = Array.from({ length: 20 }, (_, i) => contractId(i + 10));
  assert.deepEqual(parseContractList(twenty.join(' ')), { kind: 'ok', contracts: twenty });
  const tooMany = [...twenty, contractId(99)];
  assert.deepEqual(parseContractList(tooMany.join('\n')), { kind: 'too-many', count: 21, max: 20 });
  // Duplicates count once, so 20 IDs pasted twice are still within the limit.
  assert.equal(parseContractList([...twenty, ...twenty].join(',')).kind, 'ok');
  assert.equal(
    contractListMessage({ kind: 'too-many', count: 21, max: 20 }),
    '21 contracts given. Check at most 20 at a time.',
  );
});

test('an empty list asks for at least one ID', () => {
  assert.deepEqual(parseContractList(' \n, '), { kind: 'empty' });
});

test('handles are trimmed, lowercased and may start with @', () => {
  assert.equal(parseHandleInput('  @AquaWolf '), 'aquawolf');
  assert.equal(parseHandleInput('not a handle!'), null);
  assert.equal(parseHandleInput(''), null);
});

test('deployed by the applicant names the bound wallet', () => {
  const row = buildEvidenceRow(contract(), 'aquawolf');
  assert.equal(row.deployed, 'Deployed by a wallet bound to @aquawolf (GDEPLOYE...AAAAAA).');
  assert.equal(row.verification.href, `/verify/${A}`);
  assert.equal(row.verification.text, 'Source rebuilt and matched. 2 signed results on record.');
  assert.equal(row.activity, '14 distinct callers and 120 invocations in the last 30 days.');
  assert.deepEqual(row.notes, []);
});

test('not deployed by the applicant says which wallet did, when known', () => {
  const known = buildEvidenceRow(
    contract({ deployedByApplicant: 'no', attribution: null, deployer: { address: OTHER } }),
    'aquawolf',
  );
  assert.equal(
    known.deployed,
    "Not deployed by @aquawolf's wallets. Deployed by GOTHERDE...BBBBBB.",
  );
  const unknown = buildEvidenceRow(
    contract({ deployedByApplicant: 'no', attribution: null, deployer: null }),
    'aquawolf',
  );
  assert.equal(
    unknown.deployed,
    "Not deployed by @aquawolf's wallets. The deploying wallet is not known.",
  );
  const unchecked = buildEvidenceRow(contract({ deployedByApplicant: 'unknown' }), 'aquawolf');
  assert.equal(unchecked.deployed, 'Signet could not check who deployed this contract.');
});

test('a factory-created contract carries the factory note', () => {
  const row = buildEvidenceRow(
    contract({
      deployedByApplicant: 'no',
      deployer: null,
      flags: ['factory_created', 'not_deployed_by_applicant'],
    }),
    'aquawolf',
  );
  assert.equal(row.notes.length, 1);
  assert.match(row.notes[0] ?? '', /factory contract/);
});

test('partial windows say counts are lower bounds and name the window', () => {
  const row = buildEvidenceRow(
    contract({
      activity: {
        invocations30d: 5,
        distinctCallers30d: 2,
        countedSince: '2026-12-10T00:00:00.000Z',
        totalIsFloor: true,
        source: 'indexed',
      },
      flags: ['activity_window_partial'],
    }),
    'aquawolf',
  );
  assert.equal(
    row.activity,
    'at least 2 distinct callers and at least 5 invocations since 2026-12-10, within the last 30 days.',
  );
  assert.deepEqual(row.notes, [
    'Counts are lower bounds: Signet has not indexed the whole window.',
  ]);
  const unindexed = buildEvidenceRow(
    contract({ activity: { ...contract().activity, source: 'none' }, flags: ['not_indexed'] }),
    'aquawolf',
  );
  assert.equal(unindexed.activity, 'Activity not counted (not indexed).');
  assert.match(unindexed.notes[0] ?? '', /Not indexed/);
});

test('verification states are words, with no verdict on the applicant', () => {
  const text = (v: EvidenceContract['verification']) =>
    buildEvidenceRow(contract({ verification: v }), 'a').verification.text;
  assert.equal(text(null), 'Source not checked yet.');
  assert.equal(
    text({ status: 'mismatched', signedCount: 1 }),
    'A verifier found the source does not rebuild to this code.',
  );
  assert.equal(
    text({ status: 'unverified', signedCount: 0 }),
    'No verifier has matched the source yet.',
  );
  assert.equal(
    text({ status: 'verified', signedCount: 1 }),
    'Source rebuilt and matched. 1 signed result on record.',
  );
});

test('the failure states follow the grant portal and never blame the applicant', () => {
  assert.deepEqual(buildEvidenceView({ kind: 'unknown-handle', handle: 'ghost' }), {
    kind: 'message',
    title: 'No such handle',
    text: '@ghost is not bound to any wallet on Signet. Check the spelling with the applicant.',
  });
  const limited = buildEvidenceView({ kind: 'rate-limited', retryAfterSeconds: 30 });
  assert.equal(
    limited.kind === 'message' && limited.text,
    'Signet is limiting requests right now. Try again in 30 seconds.',
  );
  const unavailable = buildEvidenceView({ kind: 'unavailable' });
  assert.equal(
    unavailable.kind === 'message' && unavailable.title,
    'Signet could not check right now',
  );
});

test('no rendered string scores, approves or passes anyone', () => {
  const outcomes: EvidenceOutcome[] = [
    {
      kind: 'found',
      handle: 'aquawolf',
      network: 'testnet',
      contracts: [
        contract(),
        contract({
          address: B,
          deployedByApplicant: 'no',
          deployer: { address: OTHER },
          flags: ['not_deployed_by_applicant', 'testnet_only', 'creator_unknown'],
        }),
        contract({
          deployedByApplicant: 'unknown',
          verification: null,
          flags: ['factory_created', 'not_indexed', 'activity_window_partial'],
        }),
      ],
    },
    { kind: 'unknown-handle', handle: 'ghost' },
    { kind: 'rate-limited', retryAfterSeconds: null },
    { kind: 'unavailable' },
  ];
  const strings: string[] = [EVIDENCE_DISCLAIMER];
  const collect = (value: unknown): void => {
    if (typeof value === 'string') strings.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === 'object') Object.values(value).forEach(collect);
  };
  outcomes.forEach((outcome) => collect(buildEvidenceView(outcome)));
  strings.push(
    contractListMessage({ kind: 'empty' }),
    contractListMessage({ kind: 'invalid', invalid: ['CBAD'] }),
    contractListMessage({ kind: 'too-many', count: 21, max: 20 }),
  );
  assert.ok(strings.length > 20);
  for (const s of strings) assert.doesNotMatch(s, /score|approved|pass(ed)?\b/i, s);
  const view = buildEvidenceView(outcomes[0] as EvidenceOutcome);
  assert.equal(
    view.kind === 'rows' && view.disclaimer,
    "Evidence for a reviewer to weigh. Signet doesn't rate applicants.",
  );
  assert.equal(view.kind === 'rows' && view.rows.length, 3);
});
