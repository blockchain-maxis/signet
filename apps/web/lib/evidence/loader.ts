/**
 * @file apps/web/lib/evidence/loader.ts
 *
 * Where `/evidence` gets its data (#1173). The page calls #1172's evidence data
 * function in-process, not over HTTP. Until #1172 lands that function does not
 * exist, so the loader answers `unavailable`: the page then says Signet could
 * not check, which is true, and never that a contract was not deployed.
 */

import type { EvidenceOutcome } from './rows.ts';

export type EvidenceLoader = (
  handle: string,
  contracts: readonly string[],
) => Promise<EvidenceOutcome>;

export const loadEvidence: EvidenceLoader = async () => ({ kind: 'unavailable' });
