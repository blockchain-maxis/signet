-- Which transaction and account put each wasm version there (#1233). All four
-- are nullable: existing rows stay NULL, since the indexer never recorded the
-- transaction for them and does not guess it now.
-- AlterTable
ALTER TABLE "ContractWasmVersion" ADD COLUMN     "attribution" TEXT,
ADD COLUMN     "upgradeLedger" INTEGER,
ADD COLUMN     "upgradeTxHash" TEXT,
ADD COLUMN     "upgradedBy" TEXT;
