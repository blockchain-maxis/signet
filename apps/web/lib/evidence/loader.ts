/**
 * @file apps/web/lib/evidence/loader.ts
 *
 * Where `/evidence` gets its data (#1173): #1172's evidence function, called
 * in-process and not over HTTP, on the same per-IP budget as the API route.
 *
 * A lookup that does not finish answers `unavailable`, so the page says Signet
 * could not check, and never that a contract was not deployed.
 */

import {
  createLiveEvidenceDeps,
  getEvidence,
  type EvidenceContractResult,
  type EvidenceDeps,
} from '../api/v1/evidence.ts';
import { LIMITS, rateLimitDecision, type RateLimitRefusal } from '../rate-limit-policy.ts';
import type { EvidenceContract, EvidenceOutcome } from './rows.ts';

const WINDOW_MS = 30 * 24 * 60 * 60 * 1_000;

export interface EvidenceLoaderDeps {
  evidence?: (handle: string) => EvidenceDeps;
  limit?: (headers: Headers) => Promise<RateLimitRefusal | null>;
}

function toRowInput(contract: EvidenceContractResult, generatedAt: string): EvidenceContract {
  const { activity, deployer, verification } = contract;
  // Counting that began before the window covers all of it, so there is no date to give.
  const windowStart = Date.parse(generatedAt) - WINDOW_MS;
  const partial = activity.countedSince !== null && Date.parse(activity.countedSince) > windowStart;
  return {
    address: contract.address,
    deployedByApplicant: contract.deployedByApplicant,
    attribution: contract.attribution,
    deployer: deployer?.address ? { address: deployer.address } : null,
    verification: verification && {
      status: verification.status,
      signedCount: verification.signedCount ?? 0,
    },
    activity: {
      invocations30d: activity.invocations30d ?? 0,
      distinctCallers30d: activity.distinctCallers30d ?? 0,
      countedSince: partial ? activity.countedSince : null,
      totalIsFloor: activity.totalIsFloor,
      source: activity.source,
    },
    flags: contract.flags,
  };
}

export async function loadEvidence(
  handle: string,
  contracts: readonly string[],
  headers: Headers,
  deps: EvidenceLoaderDeps = {},
): Promise<EvidenceOutcome> {
  const limit = deps.limit ?? ((h) => rateLimitDecision(h, 'v1Evidence', LIMITS.v1Evidence));
  try {
    const refusal = await limit(headers);
    if (refusal) return { kind: 'rate-limited', retryAfterSeconds: refusal.retryAfter };

    const evidence = (deps.evidence ?? createLiveEvidenceDeps)(handle);
    const result = await getEvidence(handle, contracts.join(','), evidence);
    if (!result.ok) {
      return result.status === 404 ? { kind: 'unknown-handle', handle } : { kind: 'unavailable' };
    }
    const { network, generatedAt } = result.data;
    return {
      kind: 'found',
      handle,
      network,
      contracts: result.data.contracts.map((c) => toRowInput(c, generatedAt)),
    };
  } catch {
    return { kind: 'unavailable' };
  }
}
