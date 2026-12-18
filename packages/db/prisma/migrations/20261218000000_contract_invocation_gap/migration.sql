-- Ledger ranges the invocations worker never read, per contract (#1234). The new
-- `invocationsReadThrough` is left NULL on existing contracts on purpose: NULL means
-- not read yet, so each contract's first run after this only saves it and records
-- no gap.
-- AlterTable
ALTER TABLE "Contract" ADD COLUMN     "invocationsReadThrough" INTEGER;

-- CreateTable
CREATE TABLE "ContractInvocationGap" (
    "id" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "fromLedger" INTEGER NOT NULL,
    "toLedger" INTEGER NOT NULL,
    "detectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContractInvocationGap_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContractInvocationGap_contractId_idx" ON "ContractInvocationGap"("contractId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractInvocationGap_contractId_fromLedger_key" ON "ContractInvocationGap"("contractId", "fromLedger");

-- AddForeignKey
ALTER TABLE "ContractInvocationGap" ADD CONSTRAINT "ContractInvocationGap_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "Contract"("id") ON DELETE CASCADE ON UPDATE CASCADE;

