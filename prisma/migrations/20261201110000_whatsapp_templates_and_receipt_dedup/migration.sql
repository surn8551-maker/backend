-- AlterTable
ALTER TABLE "Order" ADD COLUMN "receiptSentAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "WhatsAppConnection"
  ADD COLUMN "otpTemplateName" TEXT,
  ADD COLUMN "otpTemplateLanguage" TEXT,
  ADD COLUMN "receiptTemplateName" TEXT,
  ADD COLUMN "receiptTemplateLanguage" TEXT,
  ADD COLUMN "receiptTemplateVarCount" INTEGER;
