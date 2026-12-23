-- Daily invocation counts per contract (#1235), rolled up from ContractInvocation
-- before the per-contract cap prunes it. Starts empty: the activity worker fills
-- it from the rows still stored on its first run.
-- CreateTable
CREATE TABLE "ContractUsageDaily" (
    "id" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "invocations" INTEGER NOT NULL,
    "failedInvocations" INTEGER NOT NULL,
    "distinctSourceAccounts" INTEGER NOT NULL,
    "firstLedger" INTEGER NOT NULL,
    "lastLedger" INTEGER NOT NULL,
    "partial" BOOLEAN NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ContractUsageDaily_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ContractUsageDaily_contractId_day_key" ON "ContractUsageDaily"("contractId", "day");

-- AddForeignKey
ALTER TABLE "ContractUsageDaily" ADD CONSTRAINT "ContractUsageDaily_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "Contract"("id") ON DELETE CASCADE ON UPDATE CASCADE;
