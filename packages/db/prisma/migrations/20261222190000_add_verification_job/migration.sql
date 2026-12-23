-- CreateTable (additive; no changes to existing tables)
CREATE TABLE "VerificationJob" (
    "id" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "wasmHash" TEXT NOT NULL,
    "contractId" TEXT,
    "network" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "submission" JSONB,
    "state" TEXT NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRunAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "lastTxHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VerificationJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "VerificationJob_dedupeKey_key" ON "VerificationJob"("dedupeKey");

-- CreateIndex
CREATE INDEX "VerificationJob_state_nextRunAt_idx" ON "VerificationJob"("state", "nextRunAt");
