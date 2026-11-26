import { randomBytes } from 'node:crypto';

/** URL-safe random token (default 128 bits). */
export const randomToken = (bytes = 16): string => randomBytes(bytes).toString('base64url');

/** Start/end instants of a shop-local (IST) date range. */
export function istRange(from: string, to: string): { gte: Date; lte: Date } {
  return { gte: new Date(`${from}T00:00:00.000+05:30`), lte: new Date(`${to}T23:59:59.999+05:30`) };
}

/** Add days to a 'YYYY-MM-DD' calendar date. */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);
