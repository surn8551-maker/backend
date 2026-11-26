import { datesInMonth, weekday } from './dates';
import type { AttendanceStatus, SalaryBasis, SalaryType } from './enums';

/** Admin-editable payroll rules (stored in PayrollPolicy). */
export interface PayrollPolicy {
  salaryBasis: SalaryBasis;
  /** Divisor for FIXED_DAYS basis, e.g. 26. */
  fixedDaysPerMonth: number;
  /** Share of a day paid for HALF_DAY, in percent (e.g. 50). */
  halfDayPercent: number;
  /** Paid casual leave days per month; extra casual leave is unpaid. */
  paidCasualLeavePerMonth: number;
  /** Paid sick leave days per month; extra sick leave is unpaid. */
  paidSickLeavePerMonth: number;
  /** Weekly off days, 0 = Sunday … 6 = Saturday. */
  weeklyOffDays: number[];
  /** Whether declared holidays are paid. */
  paidHolidays: boolean;
  /** How a working day with no attendance record is treated. */
  unmarkedWorkingDay: 'ABSENT' | 'PRESENT';
  /** Comp-off credits expire after this many days. */
  compOffValidityDays: number;
}

export const DEFAULT_PAYROLL_POLICY: PayrollPolicy = {
  salaryBasis: 'CALENDAR_DAYS',
  fixedDaysPerMonth: 26,
  halfDayPercent: 50,
  paidCasualLeavePerMonth: 1,
  paidSickLeavePerMonth: 1,
  weeklyOffDays: [],
  paidHolidays: true,
  unmarkedWorkingDay: 'ABSENT',
  compOffValidityDays: 60,
};

export interface PayrollEmployeeInput {
  salaryType: SalaryType;
  monthlySalaryPaise: number;
  dailyRatePaise: number;
  /** 'YYYY-MM-DD' */
  joinDate: string;
  exitDate: string | null;
}

export interface PayslipCalc {
  daysInMonth: number;
  employedDays: number;
  divisorDays: number;
  counts: Record<AttendanceStatus | 'UNPAID_EXCESS_LEAVE', number>;
  /** Payable days in hundredths (e.g. 2550 = 25.5 days). */
  payableUnits: number;
  payableDays: number;
  grossPaise: number;
  /** Per-day status used for the calculation, for audit display. */
  days: { date: string; status: AttendanceStatus | 'NOT_EMPLOYED'; units: number }[];
}

/**
 * Pure payroll calculation for one employee and one month.
 * attendance: explicit per-date statuses (approved leave is already written as attendance).
 */
export function computePayslip(args: {
  month: string;
  employee: PayrollEmployeeInput;
  attendance: Readonly<Record<string, AttendanceStatus>>;
  holidays: ReadonlySet<string>;
  policy: PayrollPolicy;
}): PayslipCalc {
  const { month, employee, attendance, holidays, policy } = args;
  const dates = datesInMonth(month);
  const counts: PayslipCalc['counts'] = {
    PRESENT: 0,
    HALF_DAY: 0,
    ABSENT: 0,
    CASUAL_LEAVE: 0,
    SICK_LEAVE: 0,
    COMP_OFF: 0,
    UNPAID_LEAVE: 0,
    WEEK_OFF: 0,
    HOLIDAY: 0,
    UNPAID_EXCESS_LEAVE: 0,
  };
  const monthly = employee.salaryType === 'MONTHLY';
  const weekOffPaid = monthly && policy.salaryBasis === 'CALENDAR_DAYS';
  let casualUsed = 0;
  let sickUsed = 0;
  let units = 0;
  let employedDays = 0;
  const days: PayslipCalc['days'] = [];

  for (const date of dates) {
    if (date < employee.joinDate || (employee.exitDate && date > employee.exitDate)) {
      days.push({ date, status: 'NOT_EMPLOYED', units: 0 });
      continue;
    }
    employedDays++;
    const isWeekOff = policy.weeklyOffDays.includes(weekday(date));
    const status: AttendanceStatus =
      attendance[date] ??
      (isWeekOff ? 'WEEK_OFF' : holidays.has(date) ? 'HOLIDAY' : policy.unmarkedWorkingDay);
    let u = 0;
    switch (status) {
      case 'PRESENT':
      case 'COMP_OFF':
        u = 100;
        break;
      case 'HALF_DAY':
        u = Math.min(Math.max(policy.halfDayPercent, 0), 100);
        break;
      case 'CASUAL_LEAVE':
        if (casualUsed < policy.paidCasualLeavePerMonth) u = 100;
        else counts.UNPAID_EXCESS_LEAVE++;
        casualUsed++;
        break;
      case 'SICK_LEAVE':
        if (sickUsed < policy.paidSickLeavePerMonth) u = 100;
        else counts.UNPAID_EXCESS_LEAVE++;
        sickUsed++;
        break;
      case 'WEEK_OFF':
        u = weekOffPaid ? 100 : 0;
        break;
      case 'HOLIDAY':
        u = policy.paidHolidays ? 100 : 0;
        break;
      case 'ABSENT':
      case 'UNPAID_LEAVE':
        u = 0;
        break;
    }
    counts[status]++;
    units += u;
    days.push({ date, status, units: u });
  }

  let divisorDays = 0;
  let gross = 0;
  if (monthly) {
    divisorDays = policy.salaryBasis === 'CALENDAR_DAYS' ? dates.length : policy.fixedDaysPerMonth;
    gross =
      divisorDays > 0
        ? Math.min(
            employee.monthlySalaryPaise,
            Math.round((employee.monthlySalaryPaise * units) / (divisorDays * 100)),
          )
        : 0;
  } else {
    gross = Math.round((employee.dailyRatePaise * units) / 100);
  }

  return {
    daysInMonth: dates.length,
    employedDays,
    divisorDays,
    counts,
    payableUnits: units,
    payableDays: units / 100,
    grossPaise: gross,
    days,
  };
}
