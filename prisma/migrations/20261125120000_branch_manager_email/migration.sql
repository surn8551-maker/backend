-- Add unique login email on Employee for branch-scoped Manager authentication.
ALTER TABLE "Employee" ADD COLUMN "email" TEXT;
CREATE UNIQUE INDEX "Employee_email_key" ON "Employee"("email");
