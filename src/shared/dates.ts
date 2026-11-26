/**
 * The shop operates in India. Business dates (attendance day, invoice financial year,
 * payroll month) are computed in Asia/Kolkata regardless of server timezone.
 */
export const SHOP_TZ = 'Asia/Kolkata';

const ymd = new Intl.DateTimeFormat('en-CA', {
  timeZone: SHOP_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** 'YYYY-MM-DD' of the given instant in shop timezone. */
export function toShopDate(d: Date): string {
  return ymd.format(d);
}

/** Indian financial year label (April–March), e.g. '2026-27'. */
export function financialYear(d: Date): string {
  const [y, m] = toShopDate(d).split('-').map(Number) as [number, number];
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** All 'YYYY-MM-DD' dates of a 'YYYY-MM' month. */
export function datesInMonth(month: string): string[] {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Array.from({ length: days }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`);
}

/** Day of week for a 'YYYY-MM-DD' calendar date (0 = Sunday). */
export function weekday(date: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Inclusive list of dates between two 'YYYY-MM-DD' strings. */
export function dateRange(from: string, to: string): string[] {
  const out: string[] = [];
  const [fy, fm, fd] = from.split('-').map(Number) as [number, number, number];
  const cur = new Date(Date.UTC(fy, fm - 1, fd));
  const [ty, tm, td] = to.split('-').map(Number) as [number, number, number];
  const end = Date.UTC(ty, tm - 1, td);
  while (cur.getTime() <= end && out.length < 366) {
    out.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return out;
}

export const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/** Longest shift we accept between check-in and check-out (guards against typos like 9 PM vs 9 AM). */
export const MAX_SHIFT_MINUTES = 20 * 60;

/** Minutes worked between check-in and check-out; null when either time is missing or out is not after in. */
export function workedMinutes(checkInAt: string | Date | null | undefined, checkOutAt: string | Date | null | undefined): number | null {
  if (!checkInAt || !checkOutAt) return null;
  const m = Math.round((new Date(checkOutAt).getTime() - new Date(checkInAt).getTime()) / 60000);
  return m > 0 ? m : null;
}

/** 495 → "8h 15m", 60 → "1h", 20 → "20m". */
export function formatDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return `${m}m`;
  return m ? `${h}h ${m}m` : `${h}h`;
}
