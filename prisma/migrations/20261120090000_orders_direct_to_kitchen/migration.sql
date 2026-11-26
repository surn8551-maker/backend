-- Orders now go to the kitchen as soon as they are placed. Payment becomes a separate flag.
-- Existing rows are converted in place: PENDING_PAYMENT/PAID -> PLACED, payment flag from paidAt.

CREATE TYPE "PaymentStatus" AS ENUM ('UNPAID', 'PAID');
ALTER TABLE "Order" ADD COLUMN "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'UNPAID';
ALTER TABLE "Order" ADD COLUMN "printedAt" TIMESTAMP(3);
UPDATE "Order" SET "paymentStatus" = 'PAID' WHERE "paidAt" IS NOT NULL;
-- Orders that existed before this change are treated as already printed.
UPDATE "Order" SET "printedAt" = "createdAt";

CREATE TYPE "OrderStatus_new" AS ENUM ('PLACED', 'PREPARING', 'READY', 'COMPLETED', 'CANCELLED');
ALTER TABLE "Order" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "Order" ALTER COLUMN "status" TYPE "OrderStatus_new"
  USING (CASE "status"::text WHEN 'PENDING_PAYMENT' THEN 'PLACED' WHEN 'PAID' THEN 'PLACED' ELSE "status"::text END)::"OrderStatus_new";
ALTER TABLE "OrderEvent" ALTER COLUMN "from" TYPE "OrderStatus_new"
  USING (CASE "from"::text WHEN 'PENDING_PAYMENT' THEN 'PLACED' WHEN 'PAID' THEN 'PLACED' ELSE "from"::text END)::"OrderStatus_new";
ALTER TABLE "OrderEvent" ALTER COLUMN "to" TYPE "OrderStatus_new"
  USING (CASE "to"::text WHEN 'PENDING_PAYMENT' THEN 'PLACED' WHEN 'PAID' THEN 'PLACED' ELSE "to"::text END)::"OrderStatus_new";
DROP TYPE "OrderStatus";
ALTER TYPE "OrderStatus_new" RENAME TO "OrderStatus";
ALTER TABLE "Order" ALTER COLUMN "status" SET DEFAULT 'PLACED';

CREATE INDEX "Order_paymentStatus_createdAt_idx" ON "Order"("paymentStatus", "createdAt");
