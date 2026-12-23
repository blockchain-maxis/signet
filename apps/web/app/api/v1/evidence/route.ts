import { fail, ok, withV1 } from '../../../../lib/api/v1/http.ts';
import { getEvidence } from '../../../../lib/api/v1/evidence.ts';

export const runtime = 'nodejs';

/**
 * GET /api/v1/evidence?handle=...&contracts=C...,C... (#1172)
 *
 * DRAFT NOTE: Wired to an empty/unavailable resolver until #1162 and #1161 merge.
 */
const handle = withV1(
  async (req: Request) => {
    const url = new URL(req.url, 'http://localhost');
    const applicantHandle = (url.searchParams.get('handle') ?? '').trim().toLowerCase();
    if (!applicantHandle) {
      return fail(
        'bad_request',
        'Query parameter "handle" is required.',
        { parameter: 'handle' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } },
      );
    }

    const result = await getEvidence(applicantHandle, url.searchParams.get('contracts'), {
      resolveHandle: async () => {
        throw new Error('evidence backend pending #1162 and #1161');
      },
      loadContract: async () => {
        throw new Error('evidence backend pending #1162 and #1161');
      },
    });

    if (!result.ok) {
      return fail(
        result.status === 400
          ? 'bad_request'
          : result.status === 404
            ? 'not_found'
            : 'unavailable',
        result.message,
        result.details,
        { status: result.status, headers: { 'Cache-Control': 'no-store' } },
      );
    }

    return ok(result.data, { headers: { 'Cache-Control': 'no-store' } });
  },
  { cache: 'no-store' },
);

export const GET = handle;
export const HEAD = handle;
export const OPTIONS = handle;
