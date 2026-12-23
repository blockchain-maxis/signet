-- CreateTable
CREATE TABLE "AttestationEvent" (
    "id" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "wasmHash" TEXT NOT NULL,
    "verifier" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "txHash" TEXT NOT NULL,
    "ledger" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AttestationEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AttestationEvent_network_wasmHash_idx" ON "AttestationEvent"("network", "wasmHash");
