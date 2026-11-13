/**
 * Calendar-date helpers. Purchase and expiry dates are plain local calendar
 * days ("2026-11-11"), never timestamps, so a price protection window does not
 * shift with time zones or daylight saving.
 */

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The local calendar day of a moment, as YYYY-MM-DD. */
export function localDate(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Day count since the Unix epoch for a YYYY-MM-DD string, or null if it is not a real date. */
function toDayNumber(date: string): number | null {
  const match = DATE.exec(date);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  // Rejects things like 2026-02-31, which Date would silently roll over.
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return Math.round(ms / 86_400_000);
}

export function isValidDate(date: string): boolean {
  return typeof date === 'string' && toDayNumber(date) !== null;
}

export function addDays(date: string, days: number): string {
  const base = toDayNumber(date);
  if (base === null) throw new Error(`Not a valid date: "${date}"`);
  return new Date((base + days) * 86_400_000).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (positive when `to` is later). */
export function daysBetween(from: string, to: string): number {
  const a = toDayNumber(from);
  const b = toDayNumber(to);
  if (a === null || b === null) throw new Error(`Not a valid date: "${a === null ? from : to}"`);
  return b - a;
}
