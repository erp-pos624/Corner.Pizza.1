-- Additive only: orders taken by a desktop till while offline, synced later.

ALTER TABLE "orders" ADD COLUMN "offlineCapturedAt" TIMESTAMP(3);
ALTER TABLE "orders" ADD COLUMN "needsReview" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "orders" ADD COLUMN "syncConflicts" JSONB;
CREATE INDEX "orders_needsReview_idx" ON "orders"("needsReview");

-- Short-number blocks leased to a till for printing while offline.
CREATE TABLE "order_number_leases" (
    "id" TEXT NOT NULL,
    "terminalId" TEXT NOT NULL,
    "startNumber" INTEGER NOT NULL,
    "endNumber" INTEGER NOT NULL,
    "userId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "order_number_leases_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "order_number_leases_terminalId_startNumber_idx" ON "order_number_leases"("terminalId", "startNumber");
