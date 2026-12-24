/**
 * Postgres-backed `JobStore` for the hosted verifier (#1159).
 *
 * Uses `SELECT ... FOR UPDATE SKIP LOCKED` via `$queryRaw` so concurrent
 * verifier processes never claim the same job, and upserts on `dedupeKey`
 * so repeated enqueues collapse to one row.
 *
 * When `VERIFIER_DATABASE_URL` is unset, `createJobStore` falls back to the
 * in-memory store (`memoryJobStore`) so independent operators never need
 * Postgres.
 */

import { PrismaClient } from '@signet/db';
import { memoryJobStore } from './memory.js';
import type { Job, JobKind, JobState, JobStore, NewJob } from './types.js';

export interface VerificationJobRow {
  id: string;
  dedupeKey: string;
  wasmHash: string;
  contractId: string | null;
  network: string;
  kind: string;
  submission: unknown;
  state: string;
  attempts: number;
  nextRunAt: Date;
  lastError: string | null;
  lastTxHash: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface VerificationJobPrismaClient {
  verificationJob: {
    upsert(args: {
      where: { dedupeKey: string };
      create: {
        dedupeKey: string;
        wasmHash: string;
        contractId: string | null;
        network: string;
        kind: string;
        submission?: string;
        state: string;
        attempts: number;
        nextRunAt: Date;
      };
      update: Record<string, never>;
    }): Promise<VerificationJobRow>;
    update(args: {
      where: { id: string };
      data: {
        state?: string;
        lastError?: string | null;
        lastTxHash?: string | null;
        nextRunAt?: Date;
      };
    }): Promise<VerificationJobRow>;
    findUnique(args: { where: { id: string } }): Promise<VerificationJobRow | null>;
    findMany(args: { select: { state: true } }): Promise<Array<{ state: string }>>;
  };
  $queryRaw<T = unknown>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T>;
}

export function dedupeKeyOf(job: Pick<NewJob, 'wasmHash' | 'network' | 'kind' | 'submission'>): string {
  const hash = job.wasmHash.toLowerCase();
  return job.kind === 'auto'
    ? `${job.network}:${hash}`
    : `${job.network}:${hash}:${job.submission ?? ''}`;
}

function toJob(row: VerificationJobRow): Job {
  const submission =
    row.submission === null || row.submission === undefined
      ? undefined
      : typeof row.submission === 'string'
        ? row.submission
        : JSON.stringify(row.submission);
  return {
    id: row.id,
    wasmHash: row.wasmHash,
    ...(row.contractId !== null ? { contractId: row.contractId } : {}),
    network: row.network === 'mainnet' ? 'mainnet' : 'testnet',
    kind: (row.kind === 'out_of_band' ? 'out_of_band' : 'auto') as JobKind,
    ...(submission !== undefined ? { submission } : {}),
    attempts: row.attempts,
    nextRunAt: row.nextRunAt.getTime(),
    state: row.state as JobState,
    ...(row.lastError !== null ? { lastError: row.lastError } : {}),
  };
}

export class PostgresJobStore implements JobStore {
  private readonly prisma: VerificationJobPrismaClient;

  constructor(prisma: VerificationJobPrismaClient) {
    this.prisma = prisma;
  }

  async enqueue(job: NewJob, now: number): Promise<Job> {
    const dedupeKey = dedupeKeyOf(job);
    const row = await this.prisma.verificationJob.upsert({
      where: { dedupeKey },
      create: {
        dedupeKey,
        wasmHash: job.wasmHash.toLowerCase(),
        contractId: job.contractId ?? null,
        network: job.network,
        kind: job.kind,
        ...(job.submission !== undefined ? { submission: job.submission } : {}),
        state: 'queued',
        attempts: 0,
        nextRunAt: new Date(now),
      },
      update: {},
    });
    return toJob(row);
  }

  /**
   * Atomically claims the next due job using `SELECT ... FOR UPDATE SKIP LOCKED`
   * so concurrent verifier processes never claim the same row.
   */
  async claim(now: number): Promise<Job | null> {
    const nowDate = new Date(now);
    const rows = await this.prisma.$queryRaw<VerificationJobRow[]>`
      WITH candidate AS (
        SELECT "id"
        FROM "VerificationJob"
        WHERE "state" = 'queued' AND "nextRunAt" <= ${nowDate}
        ORDER BY "nextRunAt" ASC, "createdAt" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE "VerificationJob" AS j
      SET "state" = 'running',
          "attempts" = j."attempts" + 1,
          "updatedAt" = ${nowDate}
      FROM candidate
      WHERE j."id" = candidate."id"
      RETURNING j.*
    `;
    return rows[0] ? toJob(rows[0]) : null;
  }

  async complete(id: string, lastTxHash?: string | null): Promise<void> {
    await this.prisma.verificationJob.update({
      where: { id },
      data: {
        state: 'done',
        lastError: null,
        ...(lastTxHash !== undefined ? { lastTxHash } : {}),
      },
    });
  }

  async fail(id: string, error: string, retryAt: number | null): Promise<void> {
    await this.prisma.verificationJob.update({
      where: { id },
      data:
        retryAt === null
          ? { state: 'failed', lastError: error }
          : { state: 'queued', lastError: error, nextRunAt: new Date(retryAt) },
    });
  }

  async get(id: string): Promise<Job | null> {
    const row = await this.prisma.verificationJob.findUnique({ where: { id } });
    return row ? toJob(row) : null;
  }

  async stats(): Promise<Record<JobState, number>> {
    const rows = await this.prisma.verificationJob.findMany({ select: { state: true } });
    const counts: Record<JobState, number> = { queued: 0, running: 0, done: 0, failed: 0 };
    for (const row of rows) {
      if (row.state in counts) counts[row.state as JobState]++;
    }
    return counts;
  }
}

export interface ManagedJobStore {
  store: JobStore;
  prisma: PrismaClient | null;
  close(): Promise<void>;
}

/**
 * Selects the Postgres job store when `databaseUrl` (`VERIFIER_DATABASE_URL`)
 * is configured, or falls back to the in-memory store when unset.
 */
export function createJobStore(databaseUrl: string | null): ManagedJobStore {
  if (!databaseUrl) {
    return {
      store: memoryJobStore(),
      prisma: null,
      close: async () => {},
    };
  }
  const prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
    log: ['error'],
  });
  return {
    store: new PostgresJobStore(prisma),
    prisma,
    close: () => prisma.$disconnect(),
  };
}
