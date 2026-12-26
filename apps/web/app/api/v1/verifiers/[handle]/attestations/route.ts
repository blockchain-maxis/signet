import { ok, parseHandle, parseLimit, withV1 } from '../../../../../../lib/api/v1/http.ts';
import {
  getV1VerifierAttestations,
  parseAttestationsCursor,
} from '../../../../../../lib/api/v1/verifier-attestations.ts';

export const runtime = 'nodejs';

export const VERIFIER_ATTESTATIONS_CACHE_CONTROL = 'public, s-maxage=30, stale-while-revalidate=60';

type Ctx = { params: Promise<{ handle: string }> };

/**
 * GET /api/v1/verifiers/{handle}/attestations (#1222)
 *
 * Everything one verifier has signed, including what it replaced or withdrew.
 */
function handle(req: Request, ctx: Ctx): Promise<Response> {
  return withV1(
    async (request) => {
      const { handle: raw } = await ctx.params;
      const handle = parseHandle(raw);
      const { searchParams } = new URL(request.url);
      const limit = parseLimit(searchParams.get('limit'), 25, 100);
      const cursor = parseAttestationsCursor(searchParams.get('cursor'));

      const { data, meta } = await getV1VerifierAttestations(handle, { cursor, limit });
      return ok(data, meta);
    },
    { cache: VERIFIER_ATTESTATIONS_CACHE_CONTROL },
  )(req);
}

export const GET = handle;
export const HEAD = handle;
export const OPTIONS = handle;
