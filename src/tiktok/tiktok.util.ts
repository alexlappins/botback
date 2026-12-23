/** Pure helpers of the TikTok module (no Nest, no Discord): easy to unit-test. */

export const VIEW_MILESTONES = [1_000, 5_000, 10_000, 25_000, 50_000, 100_000, 250_000, 500_000, 1_000_000, 5_000_000, 10_000_000, 50_000_000, 100_000_000];
export const FOLLOWER_MILESTONES = [100, 500, 1_000, 5_000, 10_000, 25_000, 50_000, 100_000, 250_000, 500_000, 1_000_000, 5_000_000, 10_000_000];

/** Highest milestone at or below `v`; 0 when none is reached yet. */
export function reachedMilestone(v: number, list: number[]): number {
  let out = 0;
  for (const m of list) if (v >= m) out = m;
  return out;
}

/** 999 → "999", 12 840 → "12.8K", 1 250 000 → "1.2M". Always rounds down: never shows more than there is. */
export function compact(v: number): string {
  const n = Math.max(0, Math.floor(Number.isFinite(v) ? v : 0));
  const cut = (d: number, s: string): string => {
    const x = Math.floor((n / d) * 10) / 10;
    return `${x >= 100 ? Math.floor(x) : x}${s}`;
  };
  if (n >= 1_000_000_000) return cut(1_000_000_000, 'B');
  if (n >= 1_000_000) return cut(1_000_000, 'M');
  if (n >= 1_000) return cut(1_000, 'K');
  return String(n);
}

/** 34 → "0:34", 3 725 → "1:02:05". */
export function clock(sec: number): string {
  const s = Math.max(0, Math.floor(sec || 0));
  const p = (x: number): string => String(x).padStart(2, '0');
  const h = Math.floor(s / 3600);
  return h ? `${h}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}` : `${Math.floor(s / 60)}:${p(s % 60)}`;
}

/** "2 h 10 min" for the ended-stream line and "in 3 days" tiles. */
export function spanText(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return min % 60 && h < 24 ? `${h} h ${min % 60} min` : `${h} h`;
  return `${Math.floor(h / 24)} days`;
}

/**
 * How often a posted card may refresh, by the video's time on air:
 * every pass for 2 hours, hourly for a day, every 3 hours until the plan's limit (24 h free, 72 h Premium), then never.
 */
export const PULSE_HOURS = { free: 24, premium: 72 };
export function pulseDue(postedAt: Date, lastEditAt: Date | null, now: number, hours: number): boolean {
  const age = now - postedAt.getTime();
  if (age > hours * 3_600_000) return false;
  const since = now - (lastEditAt ?? postedAt).getTime();
  if (age < 2 * 3_600_000) return since >= 8 * 60_000;
  if (age < 24 * 3_600_000) return since >= 58 * 60_000;
  return since >= 178 * 60_000;
}

/** Text that came from TikTok must never ping anyone or open Discord markup of its own. */
export function defuse(s: string): string {
  return s
    .replace(/@/g, '@\u200b')
    .replace(/<(?=[@#:&a])/g, '<\u200b')
    .replace(/\s+/g, ' ')
    .trim();
}

/** "@name", "name" or a profile link → "name"; null when it is not a TikTok handle. */
export function parseUsername(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = /^(?:https?:\/\/)?(?:www\.|m\.)?tiktok\.com\/@([\w.]{2,24})(?:[/?#].*)?$/i.exec(v.trim()) ?? /^@?([\w.]{2,24})$/.exec(v.trim());
  return m ? m[1].toLowerCase() : null;
}

export type Ping = 'none' | 'here' | 'everyone' | 'role';
export function pingText(ping: string, roleId: string | null): string {
  if (ping === 'here') return '@here';
  if (ping === 'everyone') return '@everyone';
  return ping === 'role' && roleId ? `<@&${roleId}>` : '';
}

export function fillTemplate(tpl: string, vars: Record<string, string>): string {
  return tpl
    .replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m)
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
    .slice(0, 1900);
}
