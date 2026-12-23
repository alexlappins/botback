import type { KickGame } from './entities/kick.entities';

/** Pure helpers of the Kick module. */

/** A stream that drops and returns within this time is the same stream: no second ping. */
export const GRACE_MS = 5 * 60_000;
/** Kick's developer terms: nothing from the API is kept longer than 24 hours. */
export const KEEP_MS = 23 * 3_600_000;

const RESERVED = new Set([
  'browse',
  'following',
  'categories',
  'category',
  'video',
  'videos',
  'clips',
  'search',
  'settings',
  'dashboard',
  'terms-of-service',
  'privacy-policy',
  'community-guidelines',
]);

/** "kick.com/name", "@name" or "name" → slug; null when it is something else. */
export function parseKick(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  let s = v.trim();
  const m = /^(?:https?:\/\/)?(?:www\.|m\.)?kick\.com\/([^/?#\s]+)/i.exec(s);
  if (m) s = m[1];
  s = s.replace(/^@/, '').toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{1,39}$/.test(s) && !RESERVED.has(s) ? s : null;
}

export interface GameSpan {
  name: string;
  ms: number;
}
/** Time per game in the order they were played; returning to a game adds up. */
export function gameSpans(games: KickGame[], startedAt: Date, end: Date): GameSpan[] {
  const out: GameSpan[] = [];
  games.forEach((g, i) => {
    const from = i === 0 ? startedAt.getTime() : Date.parse(g.from);
    const to = i + 1 < games.length ? Date.parse(games[i + 1].from) : end.getTime();
    const ms = Math.max(0, to - from);
    const same = out.find((x) => x.name === g.name);
    if (same) same.ms += ms;
    else out.push({ name: g.name, ms });
  });
  return out;
}

/** Games typed by an admin: trimmed, unique, at most 10. */
export function cleanGames(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) {
    const s = typeof x === 'string' ? x.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    if (s && !out.some((y) => y.toLowerCase() === s.toLowerCase())) out.push(s);
  }
  return out.slice(0, 10);
}
/** "minecraft" matches "Minecraft", "gta" matches "GTA V", "rust" does not match "Trust Issues". */
export function gameWanted(games: string[], category: string): boolean {
  if (!games.length) return true;
  const words = (s: string): string =>
    ` ${s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim()} `;
  const c = words(category);
  return games.some((g) => words(g).trim() !== '' && c.includes(words(g)));
}
