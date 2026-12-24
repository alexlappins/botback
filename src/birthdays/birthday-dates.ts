export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export interface LocalNow {
  year: number;
  month: number;
  day: number;
  hour: number;
}

export const validDate = (day: number, month: number): boolean => Number.isInteger(day) && Number.isInteger(month) && month >= 1 && month <= 12 && day >= 1 && day <= DAYS[month - 1];
export const leap = (y: number): boolean => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
export const dateText = (day: number, month: number): string => `${day} ${MONTHS[month - 1]}`;

export function validZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function localNow(tz: string, at = new Date()): LocalNow {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: validZone(tz) ? tz : 'UTC', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', hourCycle: 'h23' }).formatToParts(at);
  const n = (t: string): number => Number(parts.find((p) => p.type === t)?.value);
  return { year: n('year'), month: n('month'), day: n('day'), hour: n('hour') };
}

/** Dates greeted today: 29 February is greeted on the 28th in a common year. */
export function greetedToday(now: LocalNow): { day: number; month: number }[] {
  const out = [{ day: now.day, month: now.month }];
  if (now.month === 2 && now.day === 28 && !leap(now.year)) out.push({ day: 29, month: 2 });
  return out;
}

/** Days until the next such date, 0 = today. */
export function daysUntil(day: number, month: number, now: LocalNow): number {
  const at = (y: number): number => Date.UTC(y, month - 1, month === 2 && day === 29 && !leap(y) ? 28 : day);
  const today = Date.UTC(now.year, now.month - 1, now.day);
  const next = at(now.year) >= today ? at(now.year) : at(now.year + 1);
  return Math.round((next - today) / 86_400_000);
}

/** "24.12", "24 12", "24", "dec", "December" → numbers. */
export function parseMonth(v: string): number | null {
  const s = v.trim().toLowerCase();
  if (/^\d{1,2}$/.test(s)) return Number(s) >= 1 && Number(s) <= 12 ? Number(s) : null;
  const i = s.length >= 3 ? MONTHS.findIndex((m) => m.toLowerCase().startsWith(s)) : -1;
  return i < 0 ? null : i + 1;
}
