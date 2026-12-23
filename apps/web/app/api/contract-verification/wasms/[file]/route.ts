import { cvrDraftHandler } from '../../../../../lib/verification/cvr-draft.ts';

export const runtime = 'nodejs';

/**
 * GET /api/contract-verification/wasms/{wasm_hash}.json (#1186)
 *
 * The body of the draft Contract Verification Registry API
 * (stellar-protocol#1944), for clients that already read that draft. It sits
 * outside /api/v1 because the draft allows neither v1's envelope nor its names.
 */
const handle = cvrDraftHandler();

export const GET = handle;
export const HEAD = handle;
export const OPTIONS = handle;
