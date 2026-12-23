import type { SKRSContext2D } from '@napi-rs/canvas';

import { type Rgb, cleanName, css, cutPath, fitText, roundRectPath, setFont, wrapText } from '../cards/card-kit';
import type { RankCardStyle } from '../leveling/rank-card-renderer.service';
import { type Theme, drawAvatar, drawBackground, drawPanel, softShadow } from '../leveling/rank-sheet-renderer';
import { compact, spanText } from '../tiktok/tiktok.util';
import { badge, creatorLine, screen, setup, tile } from '../youtube/youtube-cards';
import type { GameSpan } from './kick.util';

/** Kick cards in the server's own colours: "live now" and the story of a finished stream. */

const GREEN: Rgb = { r: 83, g: 252, b: 24 };
const GREY: Rgb = { r: 150, g: 150, b: 165 };
const INK = '#0b1407';
const W = 1024;
const p2 = (n: number): string => String(n).padStart(2, '0');
const hhmm = (d: Date): string => `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())} UTC`;

export interface KickCardData {
  creator: string;
  slug: string;
  avatarUrl: string | null;
  title: string;
  category: string;
  thumbUrl: string | null;
  viewers: number;
  startedAt: Date;
}
export interface KickStoryData extends KickCardData {
  endedAt: Date;
  peak: number;
  games: GameSpan[];
}

function source(c: SKRSContext2D, t: Theme, text: string, y: number): void {
  c.textBaseline = 'alphabetic';
  c.textAlign = 'right';
  c.fillStyle = t.sub;
  setFont(c, 600, 13, t.family);
  c.fillText(text, 946, y);
}

export async function renderKickLive(d: KickCardData, style: RankCardStyle, now = new Date()): Promise<Buffer> {
  const H = 512;
  const { canvas, c, t, load } = setup(H, style);
  const thumbP = d.thumbUrl ? load(d.thumbUrl) : Promise.resolve(null);
  await drawBackground(c, style, load, W, H);
  drawPanel(c, t, 36, 36, 952, 440, 30, false);
  await drawAvatar(c, t, 116, 122, 42, d.avatarUrl, d.creator, load, GREEN);
  badge(c, t, 178, 64, 'LIVE ON KICK', GREEN, true, INK);
  creatorLine(c, t, 178, 130, 250, { creator: d.creator, handle: `kick.com/${d.slug}` });
  c.save();
  softShadow(c);
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  setFont(c, 600, 25, t.family);
  c.fillStyle = t.ink;
  wrapText(c, cleanName(d.title, 'Live now'), 356, 4).forEach((ln, i) => c.fillText(ln, 74, 214 + i * 33));
  c.restore();
  screen(c, t, await thumbP, 462, 72, 484, GREEN);
  const gap = 12;
  const side = 232;
  const mid = 872 - side * 2 - gap * 2;
  tile(c, t, 74, 366, side, 'WATCHING', d.viewers > 0 ? compact(d.viewers) : 'just started', true);
  tile(c, t, 74 + side + gap, 366, mid, 'PLAYING', cleanName(d.category, 'Just started'), false);
  tile(c, t, 74 + side + mid + gap * 2, 366, side, 'STARTED', hhmm(d.startedAt), false);
  source(c, t, `From Kick, as of ${hhmm(now)}`, 461);
  return canvas.toBuffer('image/png');
}

/** Shades for the time line: the server's two colours, lighter and darker: neighbours differ even when the two colours are the same. */
function shade(t: Theme, i: number): Rgb {
  const base = i % 2 ? t.acc2 : t.acc;
  const k = [0, 0.55, -0.4, 0.2, 0.75, -0.25][i % 6];
  const f = (v: number): number => Math.round(k >= 0 ? v + (255 - v) * k : v * (1 + k));
  return { r: f(base.r), g: f(base.g), b: f(base.b) };
}

export async function renderKickStory(d: KickStoryData, style: RankCardStyle): Promise<Buffer> {
  const H = 512;
  const { canvas, c, t, load } = setup(H, style);
  await drawBackground(c, style, load, W, H);
  drawPanel(c, t, 36, 36, 952, 440, 30, false);
  await drawAvatar(c, t, 122, 128, 48, d.avatarUrl, d.creator, load, GREY);
  badge(c, t, 192, 68, 'STREAM ENDED', { r: 84, g: 84, b: 98 }, false);
  creatorLine(c, t, 192, 136, 330, { creator: d.creator, handle: `kick.com/${d.slug}` });
  c.save();
  softShadow(c);
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  setFont(c, 600, 24, t.family);
  c.fillStyle = t.ink;
  wrapText(c, cleanName(d.title, 'Stream'), 386, 3).forEach((ln, i) => c.fillText(ln, 560, 96 + i * 32));
  c.restore();

  const len = Math.max(60_000, d.endedAt.getTime() - d.startedAt.getTime());
  const gap = 12;
  const tw = (872 - gap * 2) / 3;
  const tiles: [string, string][] = [
    ['LIVE FOR', spanText(len)],
    ['MOST VIEWERS', d.peak > 0 ? compact(d.peak) : '—'],
    ['STARTED', hhmm(d.startedAt)],
  ];
  tiles.forEach(([l, v], i) => tile(c, t, 74 + i * (tw + gap), 196, tw, l, v, i === 0));

  // The five longest games by name, the rest together.
  const sorted = [...d.games].sort((a, b) => b.ms - a.ms);
  const named = new Set(sorted.slice(0, sorted.length > 6 ? 5 : 6).map((g) => g.name));
  const list = d.games.filter((g) => named.has(g.name));
  const rest = d.games.filter((g) => !named.has(g.name));
  if (rest.length) list.push({ name: `${rest.length} more`, ms: rest.reduce((a, g) => a + g.ms, 0) });
  const total = list.reduce((a, g) => a + g.ms, 0) || 1;

  c.textAlign = 'left';
  c.fillStyle = t.sub;
  setFont(c, 700, 13, t.family);
  c.fillText('WHAT WAS ON', 74, 306);
  const bx = 74;
  const by = 320;
  const bw = 872;
  c.save();
  roundRectPath(c, bx, by, bw, 26, 13);
  c.clip();
  c.fillStyle = 'rgba(255,255,255,0.1)';
  c.fillRect(bx, by, bw, 26);
  let x = bx;
  list.forEach((g, i) => {
    const w = (g.ms / total) * bw;
    c.fillStyle = css(shade(t, i));
    c.fillRect(x, by, Math.max(2, w - (i < list.length - 1 ? 3 : 0)), 26);
    x += w;
  });
  c.restore();
  list.forEach((g, i) => {
    const cx = 74 + (i % 3) * (tw + gap);
    const cy = 384 + Math.floor(i / 3) * 34;
    cutPath(c, cx, cy - 13, 15, 15, 4);
    c.fillStyle = css(shade(t, i));
    c.fill();
    const time = spanText(g.ms);
    setFont(c, 600, 16, t.family);
    c.textAlign = 'right';
    c.fillStyle = t.sub;
    c.fillText(time, cx + tw - 8, cy);
    const f = fitText(c, cleanName(g.name, 'Stream'), tw - 44 - c.measureText(time).width, 18, 13, 600, t.family);
    c.textAlign = 'left';
    c.fillStyle = t.ink;
    c.fillText(f.text, cx + 24, cy);
  });
  source(c, t, 'From Kick', 461);
  return canvas.toBuffer('image/png');
}
