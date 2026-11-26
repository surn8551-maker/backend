-- Multi-branch assignment for staff; backfills existing single-branch assignments without altering credentials.
CREATE TABLE "EmployeeBranch" (
  "employeeId" TEXT NOT NULL,
  "branchId" TEXT NOT NULL,
  CONSTRAINT "EmployeeBranch_pkey" PRIMARY KEY ("employeeId", "branchId")
);

CREATE INDEX "EmployeeBranch_branchId_idx" ON "EmployeeBranch"("branchId");

ALTER TABLE "EmployeeBranch" ADD CONSTRAINT "EmployeeBranch_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "EmployeeBranch" ADD CONSTRAINT "EmployeeBranch_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

INSERT INTO "EmployeeBranch" ("employeeId", "branchId")
SELECT "id", "branchId" FROM "Employee" WHERE "branchId" IS NOT NULL
ON CONFLICT DO NOTHING;
