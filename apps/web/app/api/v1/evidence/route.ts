import { evidenceHandler } from '../../../../lib/api/v1/evidence.ts';

export const runtime = 'nodejs';

/**
 * GET /api/v1/evidence (#1172)
 *
 * Returns objective deployment, verification, and 30-day activity facts for a
 * grant applicant's claimed contracts, with no score or pass/fail judgement.
 */
const handle = evidenceHandler();

export const GET = handle;
export const HEAD = handle;
export const OPTIONS = handle;
