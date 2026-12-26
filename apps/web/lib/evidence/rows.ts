/**
 * @file apps/web/lib/evidence/rows.ts
 *
 * Presentation model for `/evidence` (#1173): a grant reviewer pastes a handle
 * and the contracts an applicant claims, and gets one row of facts per
 * contract from #1172's evidence loader.
 *
 * This is evidence for a reviewer to weigh, never a verdict on the applicant:
 * no total, no score, no "approved", no pass tick. Every outcome is in words,
 * and a lookup Signet could not make is said as such, never as "not deployed".
 * The error states follow `examples/grant-portal/src/verify.ts`.
 *
 * Pure: no env, no network.
 */

import { isValidHandle } from '@signet/types';
import { isContractAddress } from '../contract-address.ts';

/** The most contracts one request checks. Matches #1172's limit. */
export const MAX_EVIDENCE_CONTRACTS = 20;

/** Shown on every result, so the page is never read as a rating. */
export const EVIDENCE_DISCLAIMER =
  "Evidence for a reviewer to weigh. Signet doesn't rate applicants.";

/** The handle as typed, lowercased and without a leading `@`, or null when it is not a handle. */
export function parseHandleInput(raw: string): string | null {
  const handle = raw.trim().replace(/^@/, '').toLowerCase();
  return handle !== '' && isValidHandle(handle) ? handle : null;
}

export type ContractListParse =
  | { kind: 'ok'; contracts: string[] }
  | { kind: 'empty' }
  | { kind: 'invalid'; invalid: string[] }
  | { kind: 'too-many'; count: number; max: number };

/**
 * Splits the pasted list on commas, spaces and newlines, drops duplicates (first
 * occurrence kept, in order), and names every ID that is not a contract address.
 */
export function parseContractList(raw: string): ContractListParse {
  const seen = new Set<string>();
  const contracts: string[] = [];
  for (const token of raw.split(/[\s,]+/)) {
    if (token === '' || seen.has(token)) continue;
    seen.add(token);
    contracts.push(token);
  }
  if (contracts.length === 0) return { kind: 'empty' };
  const invalid = contracts.filter((id) => !isContractAddress(id));
  if (invalid.length > 0) return { kind: 'invalid', invalid };
  if (contracts.length > MAX_EVIDENCE_CONTRACTS) {
    return { kind: 'too-many', count: contracts.length, max: MAX_EVIDENCE_CONTRACTS };
  }
  return { kind: 'ok', contracts };
}

/** The #1172 flags, a closed set. */
export type EvidenceFlag =
  | 'factory_created'
  | 'creator_unknown'
  | 'not_indexed'
  | 'activity_window_partial'
  | 'testnet_only'
  | 'not_deployed_by_applicant';

/** The fields of a #1172 `contracts[]` entry this page reads. */
export interface EvidenceContract {
  address: string;
  deployedByApplicant: 'yes' | 'no' | 'unknown';
  attribution: { wallet: string; method: string } | null;
  deployer: { address: string } | null;
  verification: { status: 'verified' | 'mismatched' | 'unverified'; signedCount: number } | null;
  activity: {
    invocations30d: number;
    distinctCallers30d: number;
    countedSince: string | null;
    totalIsFloor: boolean;
    source: string;
  };
  flags: readonly (EvidenceFlag | string)[];
}

/** The outcome of loading evidence for a handle, as the page sees it. */
export type EvidenceOutcome =
  | { kind: 'found'; handle: string; network: string; contracts: readonly EvidenceContract[] }
  | { kind: 'unknown-handle'; handle: string }
  | { kind: 'rate-limited'; retryAfterSeconds: number | null }
  | { kind: 'unavailable' };

export interface EvidenceRow {
  address: string;
  deployed: string;
  verification: { text: string; href: string };
  activity: string;
  notes: string[];
}

export type EvidenceView =
  | { kind: 'rows'; handle: string; rows: EvidenceRow[]; disclaimer: string }
  | { kind: 'message'; title: string; text: string };

const FLAG_NOTES: Partial<Record<EvidenceFlag, string>> = {
  factory_created:
    'Created by a factory contract. Signet attributes only direct deployments, so a factory-made contract is not linked to the wallet that triggered it.',
  creator_unknown: 'Who created this contract could not be read.',
  not_indexed: 'Not indexed by Signet yet, so its activity is not counted.',
  testnet_only: 'On testnet, not mainnet.',
};

function shortAddress(address: string): string {
  return address.length <= 17 ? address : `${address.slice(0, 8)}...${address.slice(-6)}`;
}

function deployedText(contract: EvidenceContract, handle: string): string {
  if (contract.deployedByApplicant === 'yes') {
    const wallet = contract.attribution ? ` (${shortAddress(contract.attribution.wallet)})` : '';
    return `Deployed by a wallet bound to @${handle}${wallet}.`;
  }
  if (contract.deployedByApplicant === 'no') {
    return contract.deployer
      ? `Not deployed by @${handle}'s wallets. Deployed by ${shortAddress(contract.deployer.address)}.`
      : `Not deployed by @${handle}'s wallets. The deploying wallet is not known.`;
  }
  return 'Signet could not check who deployed this contract.';
}

function verificationText(contract: EvidenceContract): string {
  const v = contract.verification;
  if (!v) return 'Source not checked yet.';
  // The count is of every signed result, so it cannot say how many of them matched.
  const signed = `${v.signedCount} signed result${v.signedCount === 1 ? '' : 's'}`;
  if (v.status === 'verified') return `Source rebuilt and matched. ${signed} on record.`;
  if (v.status === 'mismatched')
    return 'A verifier found the source does not rebuild to this code.';
  return 'No verifier has matched the source yet.';
}

function activityText(contract: EvidenceContract): string {
  const a = contract.activity;
  if (a.source === 'none') return 'Activity not counted (not indexed).';
  const atLeast = a.totalIsFloor ? 'at least ' : '';
  const window = a.countedSince
    ? `since ${a.countedSince.slice(0, 10)}, within the last 30 days`
    : 'in the last 30 days';
  return `${atLeast}${a.distinctCallers30d} distinct callers and ${atLeast}${a.invocations30d} invocations ${window}.`;
}

function notesFor(contract: EvidenceContract): string[] {
  const notes: string[] = [];
  for (const flag of contract.flags) {
    const note = FLAG_NOTES[flag as EvidenceFlag];
    if (note && !notes.includes(note)) notes.push(note);
  }
  if (contract.flags.includes('activity_window_partial') || contract.activity.totalIsFloor) {
    notes.push('Counts are lower bounds: Signet has not indexed the whole window.');
  }
  return notes;
}

export function buildEvidenceRow(contract: EvidenceContract, handle: string): EvidenceRow {
  return {
    address: contract.address,
    deployed: deployedText(contract, handle),
    verification: {
      text: verificationText(contract),
      href: `/verify/${encodeURIComponent(contract.address)}`,
    },
    activity: activityText(contract),
    notes: notesFor(contract),
  };
}

/** What the page shows for a loaded outcome. */
export function buildEvidenceView(outcome: EvidenceOutcome): EvidenceView {
  switch (outcome.kind) {
    case 'found':
      return {
        kind: 'rows',
        handle: outcome.handle,
        rows: outcome.contracts.map((contract) => buildEvidenceRow(contract, outcome.handle)),
        disclaimer: EVIDENCE_DISCLAIMER,
      };
    case 'unknown-handle':
      return {
        kind: 'message',
        title: 'No such handle',
        text: `@${outcome.handle} is not bound to any wallet on Signet. Check the spelling with the applicant.`,
      };
    case 'rate-limited':
      return {
        kind: 'message',
        title: 'Too many requests',
        text:
          outcome.retryAfterSeconds === null
            ? 'Signet is limiting requests right now. Try again shortly.'
            : `Signet is limiting requests right now. Try again in ${outcome.retryAfterSeconds} seconds.`,
      };
    case 'unavailable':
      return {
        kind: 'message',
        title: 'Signet could not check right now',
        text: 'The lookup did not finish. This says nothing about the applicant. Try again later.',
      };
  }
}

/** The message for a pasted list that cannot be checked. */
export function contractListMessage(parse: Exclude<ContractListParse, { kind: 'ok' }>): string {
  switch (parse.kind) {
    case 'empty':
      return 'Paste at least one contract ID.';
    case 'invalid':
      return `${parse.invalid.length === 1 ? 'This is not a contract ID' : 'These are not contract IDs'}: ${parse.invalid.join(', ')}`;
    case 'too-many':
      return `${parse.count} contracts given. Check at most ${parse.max} at a time.`;
  }
}
