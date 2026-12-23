/** Pure helpers of the YouTube module. */

export const VIEW_STEPS = [1_000, 5_000, 10_000, 25_000, 50_000, 100_000, 250_000, 500_000, 1_000_000, 5_000_000, 10_000_000, 50_000_000, 100_000_000];
export const SUB_STEPS = [100, 500, 1_000, 5_000, 10_000, 25_000, 50_000, 100_000, 250_000, 500_000, 1_000_000, 5_000_000, 10_000_000];

/** "PT1H2M3S" → 3723; "P0D" (a stream that has not happened yet) → 0. */
export function isoSeconds(v: unknown): number {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(typeof v === 'string' ? v : '');
  return m ? Number(m[1] ?? 0) * 86_400 + Number(m[2] ?? 0) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0) : 0;
}

export type ChannelRef = { id: string } | { handle: string } | { user: string };

/** Channel link, @handle or channel id → how to look it up; null when it is something else. */
export function parseChannel(v: unknown): ChannelRef | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (/^UC[\w-]{22}$/.test(s)) return { id: s };
  const h = /^@?([\p{L}\p{N}][\p{L}\p{N}._·-]{1,58})$/u.exec(s);
  if (h) return { handle: h[1] };
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if (!/^(www\.|m\.)?youtube\.com$/i.test(u.hostname)) return null;
  const [a, b] = u.pathname.split('/').filter(Boolean).map(safeDecode);
  if (a === 'channel' && /^UC[\w-]{22}$/.test(b ?? '')) return { id: b };
  if (a?.startsWith('@') && a.length > 2) return { handle: a.slice(1) };
  if (a === 'user' && b) return { user: b };
  if (a === 'c' && b) return { handle: b };
  return null;
}
function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Video ids inside a hub notification or a channel feed. */
export function feedVideoIds(xml: string): string[] {
  const ids = [...xml.matchAll(/<yt:videoId>([\w-]{11})<\/yt:videoId>/g)].map((m) => m[1]);
  const gone = [...xml.matchAll(/ref="yt:video:([\w-]{11})"/g)].map((m) => m[1]);
  return [...new Set([...ids, ...gone])];
}

/**
 * VTubers keep a "free chat" waiting room scheduled months or years ahead.
 * Such a room is not a stream: it is announced only when the start is this close.
 */
export const ANNOUNCE_AHEAD_MS = 7 * 86_400_000;

/** How often a scheduled video has to be asked about: every minute around the start, hourly before, rarely when far away. */
export function upcomingDue(startsAt: Date | null, checkedAt: Date, now: number): boolean {
  const since = now - checkedAt.getTime();
  const left = (startsAt?.getTime() ?? now) - now;
  if (left < -86_400_000) return since >= 3_600_000; // a day late: the creator forgot about it
  if (left < 10 * 60_000) return since >= 50_000;
  if (left < ANNOUNCE_AHEAD_MS) return since >= 55 * 60_000;
  return since >= 6 * 3_600_000;
}
