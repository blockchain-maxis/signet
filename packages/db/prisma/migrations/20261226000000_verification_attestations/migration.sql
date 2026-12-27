-- "AttestationEvent" was added ahead of its worker and nothing ever wrote to it. It
-- becomes "VerificationAttestation", with the verdict and its history (#1219). The new
-- NOT NULL columns have no default, so this fails instead of guessing if a row exists.
ALTER TABLE "AttestationEvent" RENAME TO "VerificationAttestation";
ALTER TABLE "VerificationAttestation" RENAME CONSTRAINT "AttestationEvent_pkey" TO "VerificationAttestation_pkey";
DROP INDEX "AttestationEvent_network_wasmHash_idx";

ALTER TABLE "VerificationAttestation"
DROP COLUMN "network",
ALTER COLUMN "txHash" DROP NOT NULL,
ALTER COLUMN "createdAt" DROP DEFAULT,
ADD COLUMN "registryContractId" TEXT NOT NULL,
ADD COLUMN "handle" TEXT NOT NULL,
ADD COLUMN "result" TEXT NOT NULL,
ADD COLUMN "reason" INTEGER NOT NULL,
ADD COLUMN "sourceUri" TEXT NOT NULL,
ADD COLUMN "sourceSha256" TEXT,
ADD COLUMN "buildImage" TEXT NOT NULL,
ADD COLUMN "bundleHash" TEXT,
ADD COLUMN "supersededAt" TIMESTAMP(3),
ADD COLUMN "revokedAt" TIMESTAMP(3),
ADD COLUMN "revokeTxHash" TEXT;

-- The strings of packages/types/src/attestation-enums.ts.
ALTER TABLE "VerificationAttestation"
ADD CONSTRAINT "verification_attestation_method_check"
CHECK ("method" IN ('sep58_rebuild', 'sep55_attestation', 'out_of_band', 'upgrade_check'));

ALTER TABLE "VerificationAttestation"
ADD CONSTRAINT "verification_attestation_result_check"
CHECK ("result" IN ('verified', 'mismatch', 'unreproducible', 'error', 'passed', 'failed'));

-- CreateIndex
CREATE INDEX "VerificationAttestation_wasmHash_idx" ON "VerificationAttestation"("wasmHash");

-- CreateIndex
CREATE INDEX "VerificationAttestation_verifier_createdAt_idx" ON "VerificationAttestation"("verifier", "createdAt");

-- CreateIndex
CREATE INDEX "VerificationAttestation_registryContractId_wasmHash_verifie_idx" ON "VerificationAttestation"("registryContractId", "wasmHash", "verifier", "method");

-- CreateTable
CREATE TABLE "Verifier" (
    "id" TEXT NOT NULL,
    "registryContractId" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "handle" TEXT NOT NULL,
    "registeredLedger" INTEGER,
    "registeredTxHash" TEXT,
    "suspended" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Verifier_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Verifier_registryContractId_address_key" ON "Verifier"("registryContractId", "address");
