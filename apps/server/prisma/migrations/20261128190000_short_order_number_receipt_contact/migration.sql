-- Additive only: receipt contact fields and short customer-facing order numbers.

-- Receipt contact details. Existing rows keep every value they had; the new
-- columns are filled with the client's approved receipt text only where empty.
ALTER TABLE "restaurant_settings" ADD COLUMN "website" TEXT;
ALTER TABLE "restaurant_settings" ADD COLUMN "receiptAddress" TEXT;
UPDATE "restaurant_settings"
SET "website" = COALESCE("website", 'eatcornerpizza.com'),
    "receiptAddress" = COALESCE("receiptAddress", 'EASTERN COURT, REHAB 2');

-- Short order number (e.g. 10001). Older orders stay NULL and keep showing
-- their full ORD-… number; orderNumber and invoice numbers are unchanged.
ALTER TABLE "orders" ADD COLUMN "shortNumber" INTEGER;
CREATE UNIQUE INDEX "orders_shortNumber_key" ON "orders"("shortNumber");

CREATE TABLE "order_counters" (
    "id" TEXT NOT NULL,
    "value" INTEGER NOT NULL,
    CONSTRAINT "order_counters_pkey" PRIMARY KEY ("id")
);
INSERT INTO "order_counters" ("id", "value") VALUES ('order', 10000)
ON CONFLICT ("id") DO NOTHING;
