-- CreateEnum
CREATE TYPE "PrinterConnectionType" AS ENUM ('BROWSER', 'USB', 'LAN', 'BLUETOOTH');
CREATE TYPE "PrinterTransport" AS ENUM ('BROWSER_DIALOG', 'RAWBT', 'LOCAL_CONNECTOR');
CREATE TYPE "PrinterStatus" AS ENUM ('UNKNOWN', 'ONLINE', 'OFFLINE', 'ERROR');
CREATE TYPE "PrintJobKind" AS ENUM ('KOT', 'TEST_KOT');
CREATE TYPE "PrintJobStatus" AS ENUM ('PENDING', 'CLAIMED', 'PRINTED', 'FAILED');

-- CreateTable
CREATE TABLE IF NOT EXISTS "BranchPrinter" (
    "id" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "name" TEXT NOT NULL DEFAULT 'Kitchen Printer',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "connectionType" "PrinterConnectionType" NOT NULL DEFAULT 'BROWSER',
    "transport" "PrinterTransport" NOT NULL DEFAULT 'BROWSER_DIALOG',
    "connectorUrl" TEXT NOT NULL DEFAULT '',
    "connectorTokenEnc" TEXT,
    "lanHost" TEXT NOT NULL DEFAULT '',
    "lanPort" INTEGER NOT NULL DEFAULT 9100,
    "deviceName" TEXT NOT NULL DEFAULT '',
    "paperWidth" INTEGER NOT NULL DEFAULT 80,
    "autoPrintKot" BOOLEAN NOT NULL DEFAULT true,
    "status" "PrinterStatus" NOT NULL DEFAULT 'UNKNOWN',
    "lastSeenAt" TIMESTAMP(3),
    "lastTestAt" TIMESTAMP(3),
    "lastTestOk" BOOLEAN,
    "lastError" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedById" TEXT,

    CONSTRAINT "BranchPrinter_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "PrintJob" (
    "id" TEXT NOT NULL,
    "orderId" TEXT,
    "branchId" TEXT NOT NULL,
    "printerId" TEXT,
    "kind" "PrintJobKind" NOT NULL DEFAULT 'KOT',
    "status" "PrintJobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "claimedByDevice" TEXT,
    "claimedAt" TIMESTAMP(3),
    "printedAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PrintJob_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "BranchPrinter_branchId_key" ON "BranchPrinter"("branchId");
CREATE UNIQUE INDEX IF NOT EXISTS "PrintJob_orderId_kind_key" ON "PrintJob"("orderId", "kind");
CREATE INDEX IF NOT EXISTS "PrintJob_branchId_status_createdAt_idx" ON "PrintJob"("branchId", "status", "createdAt");

ALTER TABLE "BranchPrinter" ADD CONSTRAINT "BranchPrinter_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PrintJob" ADD CONSTRAINT "PrintJob_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PrintJob" ADD CONSTRAINT "PrintJob_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PrintJob" ADD CONSTRAINT "PrintJob_printerId_fkey" FOREIGN KEY ("printerId") REFERENCES "BranchPrinter"("id") ON DELETE SET NULL ON UPDATE CASCADE;
