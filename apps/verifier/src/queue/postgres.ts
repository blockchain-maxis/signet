/**
 * Postgres-backed `JobStore` for the hosted verifier (#1159).
 *
 * DRAFT NOTE: Depends on #1146 (`JobStore` interface and in-memory queue).
 * Once #1146 merges, align exported types directly with `apps/verifier/src/queue/`.
 */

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

export interface EnqueueJobInput {
  dedupeKey: string;
  wasmHash: string;
  contractId?: string | null;
  network: string;
  kind: string;
  submission?: unknown;
  nextRunAt?: Date;
}

export interface VerificationJobPrismaClient {
  verificationJob: {
    upsert(args: {
      where: { dedupeKey: string };
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    }): Promise<VerificationJobRow>;
    update(args: {
      where: { id: string };
      data: Record<string, unknown>;
    }): Promise<VerificationJobRow>;
  };
  $queryRaw<T = unknown>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T>;
}

export class PostgresJobStore {
  private readonly prisma: VerificationJobPrismaClient;

  constructor(prisma: VerificationJobPrismaClient) {
    this.prisma = prisma;
  }

  async enqueue(input: EnqueueJobInput): Promise<VerificationJobRow> {
    const nextRunAt = input.nextRunAt ?? new Date();
    return this.prisma.verificationJob.upsert({
      where: { dedupeKey: input.dedupeKey },
      create: {
        dedupeKey: input.dedupeKey,
        wasmHash: input.wasmHash.toLowerCase(),
        contractId: input.contractId ?? null,
        network: input.network,
        kind: input.kind,
        submission: input.submission ?? null,
        state: 'queued',
        attempts: 0,
        nextRunAt,
      },
      update: {},
    });
  }

  /**
   * Atomically claims the next due job using `SELECT ... FOR UPDATE SKIP LOCKED`
   * so concurrent verifier processes never claim the same row.
   */
  async claim(now: Date = new Date()): Promise<VerificationJobRow | null> {
    const rows = await this.prisma.$queryRaw<VerificationJobRow[]>`
      WITH candidate AS (
        SELECT "id"
        FROM "VerificationJob"
        WHERE "state" = 'queued' AND "nextRunAt" <= ${now}
        ORDER BY "nextRunAt" ASC, "createdAt" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE "VerificationJob" AS j
      SET "state" = 'running',
          "attempts" = j."attempts" + 1,
          "updatedAt" = ${now}
      FROM candidate
      WHERE j."id" = candidate."id"
      RETURNING j.*
    `;
    return rows[0] ?? null;
  }

  async fail(id: string, error: string, retryAt: Date): Promise<VerificationJobRow> {
    return this.prisma.verificationJob.update({
      where: { id },
      data: {
        state: 'queued',
        lastError: error,
        nextRunAt: retryAt,
      },
    });
  }

  async complete(id: string, lastTxHash?: string | null): Promise<VerificationJobRow> {
    return this.prisma.verificationJob.update({
      where: { id },
      data: {
        state: 'done',
        lastError: null,
        ...(lastTxHash !== undefined ? { lastTxHash } : {}),
      },
    });
  }
}
