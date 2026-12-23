import { fail, ok, withV1 } from '../../../../../lib/api/v1/http.ts';
import { getVerification } from '../../../../../lib/verification/verify.ts';

export const runtime = 'nodejs';

const WASM_HASH_RE = /^[0-9a-fA-F]{64}$/;

/**
 * GET /api/v1/verify/{wasmHash} (#1161)
 *
 * Returns signed verification attestations, upgrade checks, and aggregator
 * status for a 64-hex WASM hash.
 */
const handle = withV1(
  async (req: Request) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const rawHash = decodeURIComponent(pathname.split('/').filter(Boolean).pop() ?? '');
    if (!WASM_HASH_RE.test(rawHash)) {
      return fail(
        'bad_request',
        'wasmHash must be a 64-character hexadecimal string.',
        { parameter: 'wasmHash' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } },
      );
    }

    const result = await getVerification(rawHash.toLowerCase());
    if (!result.ok) {
      return fail(
        'unavailable',
        'On-chain verification source is currently unavailable.',
        undefined,
        { status: 503, headers: { 'Cache-Control': 'no-store' } },
      );
    }

    return ok(result.data, undefined, { headers: { 'Cache-Control': 'no-store' } });
  },
  { cache: 'no-store' },
);

export const GET = handle;
export const HEAD = handle;
export const OPTIONS = handle;
