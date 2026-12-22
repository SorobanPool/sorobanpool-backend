-- CreateTable
CREATE TABLE "ChainEventDeadLetter" (
    "id" TEXT NOT NULL,
    "ledger" INTEGER NOT NULL,
    "contractId" TEXT NOT NULL,
    "topic" JSONB NOT NULL,
    "value" TEXT NOT NULL,
    "ledgerClosedAt" TEXT NOT NULL,
    "error" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "lastErrorAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "retriedAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChainEventDeadLetter_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ChainEventDeadLetter_ledger_idx" ON "ChainEventDeadLetter"("ledger");

-- CreateIndex
CREATE INDEX "ChainEventDeadLetter_resolvedAt_createdAt_idx" ON "ChainEventDeadLetter"("resolvedAt", "createdAt");
