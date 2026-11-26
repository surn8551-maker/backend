import { describe, expect, it } from 'vitest';
import { computePayslip, DEFAULT_PAYROLL_POLICY, type PayrollPolicy } from './payroll';
import type { AttendanceStatus } from './enums';
import { datesInMonth } from './dates';

const monthly = {
  salaryType: 'MONTHLY' as const,
  monthlySalaryPaise: 3_000_000, // ₹30,000
  dailyRatePaise: 0,
  joinDate: '2020-01-01',
  exitDate: null,
};
const allPresent = (month: string): Record<string, AttendanceStatus> =>
  Object.fromEntries(datesInMonth(month).map((d) => [d, 'PRESENT' as const]));

const policy = (p: Partial<PayrollPolicy> = {}): PayrollPolicy => ({ ...DEFAULT_PAYROLL_POLICY, ...p });

describe('computePayslip', () => {
  it('pays the full salary for a fully present month (calendar basis)', () => {
    const r = computePayslip({ month: '2026-11', employee: monthly, attendance: allPresent('2026-11'), holidays: new Set(), policy: policy() });
    expect(r.daysInMonth).toBe(30);
    expect(r.grossPaise).toBe(3_000_000);
  });

  it('deducts absences and pays half days at the configured share', () => {
    const att = allPresent('2026-11');
    att['2026-11-03'] = 'ABSENT';
    att['2026-11-04'] = 'HALF_DAY';
    const r = computePayslip({ month: '2026-11', employee: monthly, attendance: att, holidays: new Set(), policy: policy() });
    expect(r.payableDays).toBe(28.5);
    expect(r.grossPaise).toBe(Math.round((3_000_000 * 2850) / 3000));
  });

  it('pays casual/sick leave up to the monthly quota only', () => {
    const att = allPresent('2026-11');
    att['2026-11-10'] = 'CASUAL_LEAVE';
    att['2026-11-11'] = 'CASUAL_LEAVE';
    att['2026-11-12'] = 'SICK_LEAVE';
    const r = computePayslip({ month: '2026-11', employee: monthly, attendance: att, holidays: new Set(), policy: policy() });
    expect(r.counts.UNPAID_EXCESS_LEAVE).toBe(1);
    expect(r.payableDays).toBe(29);
  });

  it('treats unmarked weekly offs as paid on calendar basis and unpaid on fixed-day basis (capped)', () => {
    const att: Record<string, AttendanceStatus> = {};
    for (const d of datesInMonth('2026-11')) att[d] = 'PRESENT';
    for (const d of ['2026-11-01', '2026-11-08', '2026-11-15', '2026-11-22', '2026-11-29']) delete att[d]; // Sundays
    const cal = computePayslip({ month: '2026-11', employee: monthly, attendance: att, holidays: new Set(), policy: policy({ weeklyOffDays: [0] }) });
    expect(cal.counts.WEEK_OFF).toBe(5);
    expect(cal.grossPaise).toBe(3_000_000);
    const fixed = computePayslip({ month: '2026-11', employee: monthly, attendance: att, holidays: new Set(), policy: policy({ weeklyOffDays: [0], salaryBasis: 'FIXED_DAYS', fixedDaysPerMonth: 26 }) });
    expect(fixed.payableDays).toBe(25);
    expect(fixed.grossPaise).toBe(Math.round(3_000_000 * 25 / 26));
  });

  it('prorates a mid-month joiner and counts comp-off as paid', () => {
    const att = allPresent('2026-11');
    att['2026-11-20'] = 'COMP_OFF';
    const r = computePayslip({ month: '2026-11', employee: { ...monthly, joinDate: '2026-11-16' }, attendance: att, holidays: new Set(), policy: policy() });
    expect(r.employedDays).toBe(15);
    expect(r.grossPaise).toBe(1_500_000);
  });

  it('pays daily-rate staff per payable day and applies unmarked-day policy', () => {
    const r = computePayslip({
      month: '2026-11',
      employee: { ...monthly, salaryType: 'DAILY', dailyRatePaise: 80_000 },
      attendance: { '2026-11-02': 'PRESENT', '2026-11-03': 'HALF_DAY' },
      holidays: new Set(['2026-11-09']),
      policy: policy({ paidHolidays: false }),
    });
    expect(r.payableDays).toBe(1.5);
    expect(r.grossPaise).toBe(120_000);
  });
});
