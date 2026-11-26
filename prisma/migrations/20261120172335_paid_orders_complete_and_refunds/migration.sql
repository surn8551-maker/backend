-- AlterEnum
ALTER TYPE "PaymentStatus" ADD VALUE 'REFUNDED';

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "refundedAt" TIMESTAMP(3),
ADD COLUMN     "refundedById" TEXT;

-- Paid orders are complete as soon as payment is confirmed (no cooking/ready/served steps any more).
UPDATE "Order"
SET "status" = 'COMPLETED', "completedAt" = COALESCE("completedAt", "paidAt", now())
WHERE "paymentStatus" = 'PAID' AND "status" IN ('PLACED', 'PREPARING', 'READY');
