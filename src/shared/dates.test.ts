import { describe, expect, it } from 'vitest';
import { formatDuration, workedMinutes } from './dates';

describe('working hours', () => {
  it('counts minutes between check-in and check-out', () => {
    expect(workedMinutes('2026-11-21T09:00:00+05:30', '2026-11-21T17:15:00+05:30')).toBe(495);
  });
  it('handles a shift past midnight', () => {
    expect(workedMinutes('2026-11-21T18:00:00+05:30', '2026-11-22T01:30:00+05:30')).toBe(450);
  });
  it('is null when a time is missing or out is not after in', () => {
    expect(workedMinutes('2026-11-21T09:00:00+05:30', null)).toBeNull();
    expect(workedMinutes(null, '2026-11-21T09:00:00+05:30')).toBeNull();
    expect(workedMinutes('2026-11-21T09:00:00+05:30', '2026-11-21T09:00:00+05:30')).toBeNull();
  });
  it('formats durations', () => {
    expect(formatDuration(495)).toBe('8h 15m');
    expect(formatDuration(60)).toBe('1h');
    expect(formatDuration(20)).toBe('20m');
    expect(formatDuration(0)).toBe('0m');
  });
});
