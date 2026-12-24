import { MONTHS, localNow } from '../birthdays/birthday-dates';

const DAY = 86_400_000;
const NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

export interface Week {
  /** Eight local midnights: day i is [edges[i], edges[i + 1]). */
  edges: Date[];
  labels: string[];
  /** "14–20 December" */
  period: string;
}

/** The moment a calendar day starts in a time zone (also on the days when clocks change). */
export function dayStart(tz: string, year: number, month: number, day: number): Date {
  const want = Date.UTC(year, month - 1, day);
  let t = want;
  for (let i = 0; i < 3; i++) {
    const p = localNow(tz, new Date(t));
    const minutes = Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, minute: 'numeric' }).format(new Date(t)));
    t += want - Date.UTC(p.year, p.month - 1, p.day, p.hour, minutes);
  }
  return new Date(t);
}

/** The seven full days before today; `back` = 1 gives the seven before those. */
export function weekBefore(tz: string, now = new Date(), back = 0): Week {
  const p = localNow(tz, now);
  const today = Date.UTC(p.year, p.month - 1, p.day);
  const days = Array.from({ length: 8 }, (_, i) => new Date(today - (7 * (back + 1) - i) * DAY));
  const a = days[0];
  const b = days[6];
  const left = a.getUTCMonth() === b.getUTCMonth() ? `${a.getUTCDate()}` : `${a.getUTCDate()} ${MONTHS[a.getUTCMonth()]} `;
  return {
    edges: days.map((d) => dayStart(tz, d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())),
    labels: days.slice(0, 7).map((d) => NAMES[d.getUTCDay()]),
    period: `${left}–${left.endsWith(' ') ? ' ' : ''}${b.getUTCDate()} ${MONTHS[b.getUTCMonth()]}`,
  };
}

/** Minutes on air for each day of the week. */
export function minutesByDay(sessions: { startedAt: Date; endedAt: Date | null }[], edges: Date[], now = new Date()): number[] {
  return edges.slice(0, 7).map((from, i) => {
    const to = edges[i + 1].getTime();
    const ms = sessions.reduce((sum, s) => sum + Math.max(0, Math.min(to, (s.endedAt ?? now).getTime()) - Math.max(from.getTime(), s.startedAt.getTime())), 0);
    return Math.round(ms / 60_000);
  });
}

/** Whole percents, or undefined when there is nothing to compare with. */
export function change(now: number, before: number): number | undefined {
  return before > 0 ? Math.max(-100, Math.min(999, Math.round(((now - before) / before) * 100))) : undefined;
}

/** "stream_online" / "stream_offline" rows of the dashboard feed → sessions. A start without an end is dropped unless it is still on. */
export function pairFeed(rows: { guildId: string; kind: string; tag: string; at: Date }[]): { guildId: string; tag: string; startedAt: Date; endedAt: Date | null }[] {
  const open = new Map<string, Date>();
  const out: { guildId: string; tag: string; startedAt: Date; endedAt: Date | null }[] = [];
  for (const r of rows) {
    const key = `${r.guildId}/${r.tag}`;
    if (r.kind === 'stream_online') open.set(key, r.at);
    else {
      const startedAt = open.get(key);
      open.delete(key);
      if (startedAt && r.at.getTime() - startedAt.getTime() < 2 * DAY) out.push({ guildId: r.guildId, tag: r.tag, startedAt, endedAt: r.at });
    }
  }
  for (const [key, startedAt] of open) {
    const cut = key.indexOf('/');
    out.push({ guildId: key.slice(0, cut), tag: key.slice(cut + 1), startedAt, endedAt: null });
  }
  return out;
}
