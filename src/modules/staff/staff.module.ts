import { Module } from '@nestjs/common';
import { EmployeesController, EmployeesService } from './employees';
import { AttendanceController, AttendanceService } from './attendance';
import { LeaveController, LeaveService } from './leave';
import { PayrollController, PayrollService } from './payroll';

/** HR: employees, attendance (check-in/out), leave/comp-off/holidays and payroll. */
@Module({
  providers: [EmployeesService, AttendanceService, LeaveService, PayrollService],
  controllers: [EmployeesController, AttendanceController, LeaveController, PayrollController],
})
export class StaffModule {}
