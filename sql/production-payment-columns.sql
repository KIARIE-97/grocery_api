-- Run once against the production PostgreSQL database before deploying the
-- payment callback code with PG_SYNC=false. Back up the database first.

ALTER TABLE "payment"
  ALTER COLUMN phone_number DROP NOT NULL;

ALTER TABLE "payment"
  ADD COLUMN IF NOT EXISTS "checkoutRequestId" text,
  ADD COLUMN IF NOT EXISTS "merchantRequestId" text,
  ADD COLUMN IF NOT EXISTS "transactionId" text;

CREATE UNIQUE INDEX IF NOT EXISTS "IDX_payment_checkoutRequestId_unique"
  ON "payment" ("checkoutRequestId")
  WHERE "checkoutRequestId" IS NOT NULL;
