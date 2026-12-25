import { contractBadgeHandler } from '../../../../../../lib/api/v1/contract-badge.ts';

export const runtime = 'nodejs';

/**
 * GET /api/v1/badge/contract/{address}.svg (#1184)
 *
 * How a contract's live code was checked against its source: always a 200
 * SVG, its state in X-Signet-Badge-State.
 */
const handle = contractBadgeHandler();

export const GET = handle;
export const HEAD = handle;
