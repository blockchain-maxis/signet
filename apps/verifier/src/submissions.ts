/**
 * Intake for out-of-band submissions (#1153): `POST /submissions` on the
 * health server (#1155), and the job it becomes.
 *
 * The route exists only when `VERIFIER_SUBMIT_TOKEN` is set; without it the
 * server answers 404, as for any unknown path. With it:
 *
 *   - per-IP rate limit first (429), so a wrong token cannot be guessed fast;
 *   - `Authorization: Bearer <token>`, compared in constant time (401);
 *   - a body over 16 KiB is refused without being read further (413);
 *   - the body is a submission as `parseSubmission` defines it (400 lists
 *     every problem);
 *   - an accepted one is queued as an `out_of_band` job and answered 202 with
 *     the job id. The same submission again gets the same id: the queue
 *     (#1146) dedupes `out_of_band` jobs on the wasm hash plus the submission,
 *     and the submission is stored in a canonical form so key order and
 *     spacing in the request do not make a second job.
 *
 * The client IP is the socket's address. `X-Forwarded-For` is not trusted:
 * behind a proxy every caller shares the proxy's budget, which errs toward
 * refusing, not toward letting one caller through as many.
 */

import { timingSafeEqual, createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { parseSubmission, type Submission } from './tiers/out-of-band';
import type { Job, NewJob } from './queue/types';

export const MAX_SUBMISSION_BYTES = 16 * 1024;
export const DEFAULT_SUBMISSIONS_PER_MINUTE = 10;

export interface SubmissionsDeps {
  /** `VERIFIER_SUBMIT_TOKEN`. Null or empty turns the route off. */
  token: string | null;
  network: 'testnet' | 'mainnet';
  /** The job store's `enqueue`. */
  enqueue(job: NewJob, now: number): Promise<Job>;
  perMinute?: number;
  now?: () => number;
}

/** The submission as stored on the job: keys sorted, no whitespace. */
export function canonicalSubmission(submission: Submission): string {
  const sort = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sort);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((k) => [k, sort((value as Record<string, unknown>)[k])]),
      );
    }
    return value;
  };
  return JSON.stringify(sort(submission));
}

export function submissionJob(submission: Submission, network: 'testnet' | 'mainnet'): NewJob {
  return {
    kind: 'out_of_band',
    wasmHash: submission.wasmHash,
    network,
    submission: canonicalSubmission(submission),
  };
}

/** Constant-time comparison that does not leak the token's length. */
function tokenMatches(header: string | undefined, token: string): boolean {
  const presented = /^Bearer (.+)$/.exec(header ?? '')?.[1] ?? '';
  const a = createHash('sha256').update(presented).digest();
  const b = createHash('sha256').update(token).digest();
  return timingSafeEqual(a, b);
}

/** A fixed one-minute window per IP. */
export function rateLimiter(perMinute: number) {
  const windows = new Map<string, { start: number; count: number }>();
  return (ip: string, now: number): boolean => {
    for (const [key, w] of windows) if (now - w.start >= 60_000) windows.delete(key);
    const w = windows.get(ip) ?? { start: now, count: 0 };
    w.count++;
    windows.set(ip, w);
    return w.count <= perMinute;
  };
}

type BodyResult = { ok: true; text: string } | { ok: false };

function readBody(req: IncomingMessage, limit: number): Promise<BodyResult> {
  return new Promise((resolve) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      resolve({ ok: false });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        resolve({ ok: false });
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!done) resolve({ ok: true, text: Buffer.concat(chunks).toString('utf8') });
    });
    req.on('error', () => {
      if (!done) resolve({ ok: false });
    });
  });
}

/**
 * Handles `/submissions`. Returns false when the route is off, so the server
 * falls through to its 404.
 */
export function submissionsHandler(deps: SubmissionsDeps) {
  const allow = rateLimiter(deps.perMinute ?? DEFAULT_SUBMISSIONS_PER_MINUTE);
  const now = deps.now ?? Date.now;
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    if (!deps.token) return false;
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
      return true;
    };
    if (req.method !== 'POST') return send(405, { error: 'method_not_allowed' }, { allow: 'POST' });
    if (!allow(req.socket.remoteAddress ?? 'unknown', now())) {
      return send(429, { error: 'rate_limited' }, { 'retry-after': '60' });
    }
    if (!tokenMatches(req.headers.authorization, deps.token)) {
      return send(401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
    }
    const body = await readBody(req, MAX_SUBMISSION_BYTES);
    if (!body.ok) return send(413, { error: 'too_large', limit: MAX_SUBMISSION_BYTES });
    let raw: unknown;
    try {
      raw = JSON.parse(body.text);
    } catch {
      return send(400, { error: 'invalid_json' });
    }
    const parsed = parseSubmission(raw);
    if (!parsed.ok) return send(400, { error: 'invalid_submission', problems: parsed.errors });
    // The server does not catch a rejected handler, so a store failure is
    // answered here instead of ending the process.
    try {
      const job = await deps.enqueue(submissionJob(parsed.value, deps.network), now());
      return send(202, { id: job.id, state: job.state });
    } catch {
      return send(503, { error: 'queue_unavailable' });
    }
  };
}
