-- AlterTable
ALTER TABLE "Pool" ADD COLUMN "settledAt" TIMESTAMP(3),
ADD COLUMN "closedAt" TIMESTAMP(3);

-- Backfill settledAt and closedAt from existing endedAt
UPDATE "Pool"
SET "settledAt" = "endedAt"
WHERE "state" = 'Settled' AND "endedAt" IS NOT NULL AND "settledAt" IS NULL;

UPDATE "Pool"
SET "closedAt" = "endedAt"
WHERE "state" IN ('Settled', 'Expired', 'Failed', 'Cancelled') AND "endedAt" IS NOT NULL AND "closedAt" IS NULL;
