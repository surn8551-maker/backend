-- Branches, cashier scoping, branch prices and coupons. Existing data moves to the main branch.
CREATE TABLE "Branch" (
  "id" TEXT NOT NULL, "code" TEXT NOT NULL, "name" TEXT NOT NULL,
  "address" TEXT NOT NULL DEFAULT '', "phone" TEXT NOT NULL DEFAULT '', "gstin" TEXT, "fssaiNo" TEXT,
  "gstEnabled" BOOLEAN NOT NULL DEFAULT true, "isMain" BOOLEAN NOT NULL DEFAULT false, "active" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Branch_pkey" PRIMARY KEY ("id"));
CREATE UNIQUE INDEX "Branch_code_key" ON "Branch"("code");
-- Only one main branch can ever exist.
CREATE UNIQUE INDEX "Branch_one_main" ON "Branch"("isMain") WHERE "isMain";
INSERT INTO "Branch" ("id","code","name","gstEnabled","isMain","updatedAt")
VALUES ('main','LFC','Main branch', COALESCE((SELECT "gstEnabled" FROM "Settings" WHERE "id"=1), true), true, CURRENT_TIMESTAMP);

CREATE TABLE "BranchMenuItem" (
  "branchId" TEXT NOT NULL, "menuItemId" TEXT NOT NULL, "pricePaise" INTEGER, "available" BOOLEAN NOT NULL DEFAULT true,
  "updatedAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "BranchMenuItem_pkey" PRIMARY KEY ("branchId","menuItemId"));
ALTER TABLE "BranchMenuItem" ADD CONSTRAINT "BranchMenuItem_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BranchMenuItem" ADD CONSTRAINT "BranchMenuItem_menuItemId_fkey" FOREIGN KEY ("menuItemId") REFERENCES "MenuItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "Coupon" (
  "id" TEXT NOT NULL, "code" TEXT NOT NULL, "type" "OfferType" NOT NULL, "value" INTEGER NOT NULL, "maxDiscountPaise" INTEGER,
  "minOrderPaise" INTEGER NOT NULL DEFAULT 0, "branchId" TEXT, "startsAt" TIMESTAMP(3), "endsAt" TIMESTAMP(3), "usageLimit" INTEGER,
  "perCustomerLimit" INTEGER, "active" BOOLEAN NOT NULL DEFAULT true, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "Coupon_pkey" PRIMARY KEY ("id"));
CREATE UNIQUE INDEX "Coupon_code_key" ON "Coupon"("code");
ALTER TABLE "Coupon" ADD CONSTRAINT "Coupon_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Offer" ADD COLUMN "branchId" TEXT;
ALTER TABLE "Offer" ADD CONSTRAINT "Offer_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Employee" ADD COLUMN "branchId" TEXT;
ALTER TABLE "Employee" ADD CONSTRAINT "Employee_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;
UPDATE "Employee" SET "branchId"='main' WHERE "role"<>'OWNER';

ALTER TABLE "Order" ADD COLUMN "branchId" TEXT, ADD COLUMN "couponId" TEXT, ADD COLUMN "couponCode" TEXT, ADD COLUMN "couponDiscountPaise" INTEGER NOT NULL DEFAULT 0;
UPDATE "Order" SET "branchId"='main';
ALTER TABLE "Order" ALTER COLUMN "branchId" SET NOT NULL;
ALTER TABLE "Order" ADD CONSTRAINT "Order_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Order" ADD CONSTRAINT "Order_couponId_fkey" FOREIGN KEY ("couponId") REFERENCES "Coupon"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "Order_branchId_paidAt_idx" ON "Order"("branchId","paidAt");
CREATE INDEX "Order_couponId_idx" ON "Order"("couponId");

ALTER TABLE "InvoiceCounter" ADD COLUMN "branchId" TEXT;
UPDATE "InvoiceCounter" SET "branchId"='main';
ALTER TABLE "InvoiceCounter" ALTER COLUMN "branchId" SET NOT NULL;
ALTER TABLE "InvoiceCounter" DROP CONSTRAINT "InvoiceCounter_pkey", ADD CONSTRAINT "InvoiceCounter_pkey" PRIMARY KEY ("branchId","billType","fy");
ALTER TABLE "InvoiceCounter" ADD CONSTRAINT "InvoiceCounter_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Invoice" ADD COLUMN "branchId" TEXT;
UPDATE "Invoice" SET "branchId"='main';
ALTER TABLE "Invoice" ALTER COLUMN "branchId" SET NOT NULL;
DROP INDEX "Invoice_billType_fy_seq_key";
CREATE UNIQUE INDEX "Invoice_branchId_billType_fy_seq_key" ON "Invoice"("branchId","billType","fy","seq");
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
