-- AlterTable
ALTER TABLE "Category" ADD COLUMN "branchId" TEXT;

-- CreateIndex
CREATE INDEX "Category_branchId_idx" ON "Category"("branchId");

-- AddForeignKey
ALTER TABLE "Category" ADD CONSTRAINT "Category_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;
