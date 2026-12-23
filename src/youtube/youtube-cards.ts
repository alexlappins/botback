import { createCanvas, type Image, type SKRSContext2D } from '@napi-rs/canvas';

import {
  type Rgb,
  cleanName,
  css,
  cutPath,
  drawCover,
  ensureCardFonts,
  fetchImage,
  fillSpaced,
  fitText,
  roundRectPath,
  setFont,
  wrapText,
} from '../cards/card-kit';
import type { RankCardStyle } from '../leveling/rank-card-renderer.service';
import { type Theme, buildTheme, drawAvatar, drawBackground, drawPanel, softShadow } from '../leveling/rank-sheet-renderer';
import { clock, compact, spanText } from '../tiktok/tiktok.util';
import type { YtKind, YtState } from './entities/youtube.entities';

/**
 * YouTube cards in the server's own colours. The thumbnail is shown whole and
 * untouched (YouTube's rules), so everything of ours stays around it.
 */

const RED: Rgb = { r: 255, g: 56, b: 56 };
const GREY: Rgb = { r: 150, g: 150, b: 165 };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const p2 = (n: number): string => String(n).padStart(2, '0');
const hhmm = (d: Date): string => `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())} UTC`;

export interface YtCardData {
  kind: YtKind;
  state: YtState;
  creator: string;
  handle: string;
  avatarUrl: string | null;
  title: string;
  thumbUrl: string | null;
  duration: number;
  startsAt: Date | null;
  endedAt: Date | null;
  views: number;
  likes: number | null;
  comments: number | null;
  viewers: number;
}
export interface YtMilestoneData {
  kind: 'views' | 'subscribers';
  value: number;
  creator: string;
  handle: string;
  avatarUrl: string | null;
  title: string;
  thumbUrl: string | null;
}

const W = 1024;

export function setup(H: number, style: RankCardStyle) {
  ensureCardFonts();
  const canvas = createCanvas(W, H);
  const c = canvas.getContext('2d');
  const cache = new Map<string, Promise<Image | null>>();
  const load = (url: string): Promise<Image | null> => {
    let p = cache.get(url);
    if (!p) cache.set(url, (p = fetchImage(url)));
    return p;
  };
  return { canvas, c, t: buildTheme(style, null), load };
}

export function badge(c: SKRSContext2D, t: Theme, x: number, y: number, text: string, col: Rgb, dot: boolean, ink = '#ffffff'): number {
  setFont(c, 700, 15, t.family);
  let w = 28 + (dot ? 18 : 0);
  for (const ch of text) w += c.measureText(ch).width + 2;
  c.save();
  c.shadowColor = css(col, 0.6);
  c.shadowBlur = 14;
  cutPath(c, x, y, w, 30, 8);
  c.fillStyle = css(col);
  c.fill();
  c.restore();
  c.fillStyle = ink;
  if (dot) {
    c.beginPath();
    c.arc(x + 17, y + 15, 5, 0, Math.PI * 2);
    c.fill();
  }
  c.textBaseline = 'middle';
  fillSpaced(c, text, x + 14 + (dot ? 18 : 0), y + 16, 2, 'left');
  c.textBaseline = 'alphabetic';
  return w;
}

export function tile(c: SKRSContext2D, t: Theme, x: number, y: number, w: number, label: string, value: string, hot: boolean): void {
  c.save();
  cutPath(c, x, y, w, 72, 10);
  c.fillStyle = hot ? css(t.acc, 0.2) : 'rgba(255,255,255,0.07)';
  c.fill();
  c.strokeStyle = hot ? css(t.acc, 0.75) : 'rgba(255,255,255,0.16)';
  c.lineWidth = hot ? 1.5 : 1;
  c.stroke();
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  c.fillStyle = t.sub;
  setFont(c, 700, 12, t.family);
  fillSpaced(c, label, x + 14, y + 25, 2, 'left');
  const v = fitText(c, value, w - 28, 27, 14, 700, t.family);
  c.fillStyle = t.ink;
  c.fillText(v.text, x + 14, y + 57);
  c.restore();
}

/** 16:9 thumbnail in a glowing frame, never covered by anything. */
export function screen(c: SKRSContext2D, t: Theme, img: Image | null, x: number, y: number, w: number, glow: Rgb): void {
  const h = (w * 9) / 16;
  c.save();
  c.shadowColor = css(glow, 0.55);
  c.shadowBlur = 34;
  roundRectPath(c, x - 5, y - 5, w + 10, h + 10, 18);
  c.fillStyle = css(glow);
  c.fill();
  c.restore();
  roundRectPath(c, x - 3, y - 3, w + 6, h + 6, 16);
  c.fillStyle = '#0b0a12';
  c.fill();
  c.save();
  roundRectPath(c, x, y, w, h, 13);
  c.clip();
  if (img) drawCover(c, img, x, y, w, h);
  else {
    const g = c.createLinearGradient(x, y, x + w, y + h);
    g.addColorStop(0, css(t.acc, 0.8));
    g.addColorStop(1, css(t.acc2, 0.3));
    c.fillStyle = '#14121f';
    c.fillRect(x, y, w, h);
    c.fillStyle = g;
    c.fillRect(x, y, w, h);
    const r = 38;
    c.beginPath();
    c.moveTo(x + w / 2 - r * 0.6, y + h / 2 - r);
    c.lineTo(x + w / 2 + r, y + h / 2);
    c.lineTo(x + w / 2 - r * 0.6, y + h / 2 + r);
    c.closePath();
    c.fillStyle = 'rgba(255,255,255,0.85)';
    c.fill();
  }
  c.restore();
}

export function creatorLine(c: SKRSContext2D, t: Theme, x: number, y: number, maxW: number, d: { creator: string; handle: string }): void {
  c.save();
  softShadow(c);
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  const n = fitText(c, cleanName(d.creator, 'Creator'), maxW, 34, 18, 700, t.family);
  c.fillStyle = t.ink;
  c.fillText(n.text, x, y);
  if (d.handle) {
    const u = fitText(c, d.handle, maxW, 17, 12, 600, t.family);
    c.fillStyle = t.sub;
    c.fillText(u.text, x, y + 25);
  }
  c.restore();
}

export function badgeText(kind: YtKind, state: YtState): string {
  if (state === 'upcoming') return kind === 'premiere' ? 'PREMIERE SOON' : 'STREAM SOON';
  if (state === 'live') return kind === 'premiere' ? 'PREMIERE' : 'LIVE';
  if (kind === 'stream') return 'STREAM ENDED';
  return kind === 'short' ? 'NEW SHORT' : 'NEW VIDEO';
}

export async function renderYtCard(d: YtCardData, style: RankCardStyle, now = new Date()): Promise<Buffer> {
  const H = 512;
  const { canvas, c, t, load } = setup(H, style);
  const thumbP = d.thumbUrl ? load(d.thumbUrl) : Promise.resolve(null);
  await drawBackground(c, style, load, W, H);
  drawPanel(c, t, 36, 36, 952, 440, 30, false);
  const live = d.state === 'live';
  const over = d.state === 'done' && d.kind === 'stream';
  const col = over ? GREY : live || d.state === 'done' ? RED : t.acc;

  await drawAvatar(c, t, 116, 122, 42, d.avatarUrl, d.creator, load, live ? RED : t.rank);
  const deep = d.state === 'upcoming' ? { r: col.r * 0.55, g: col.g * 0.55, b: col.b * 0.55 } : col;
  badge(c, t, 178, 64, badgeText(d.kind, d.state), over ? { r: 84, g: 84, b: 98 } : deep, live);
  creatorLine(c, t, 178, 130, 250, d);

  c.save();
  softShadow(c);
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  setFont(c, 600, 25, t.family);
  c.fillStyle = t.ink;
  wrapText(c, cleanName(d.title, 'YouTube video'), 356, 4).forEach((ln, i) => c.fillText(ln, 74, 214 + i * 33));
  c.restore();

  screen(c, t, await thumbP, 462, 72, 484, col);

  const n = (v: number | null): string => (v === null ? '—' : compact(v));
  let tiles: [string, string][];
  if (d.state === 'upcoming') {
    const s = d.startsAt ?? now;
    tiles = [
      ['DATE', `${DAYS[s.getUTCDay()]}, ${s.getUTCDate()} ${MONTHS[s.getUTCMonth()]}`],
      ['STARTS', hhmm(s)],
    ];
    if (d.duration > 0) tiles.push(['LENGTH', clock(d.duration)]);
  } else if (live) {
    tiles = [
      ['WATCHING', d.viewers > 0 ? compact(d.viewers) : 'just started'],
      ['STARTED', d.startsAt ? hhmm(d.startsAt) : '—'],
      ['LIKES', n(d.likes)],
    ];
  } else if (over) {
    const len = d.startsAt && d.endedAt ? d.endedAt.getTime() - d.startsAt.getTime() : 0;
    tiles = [
      ['LASTED', len > 0 ? spanText(len) : '—'],
      ['VIEWS', n(d.views)],
      ['LIKES', n(d.likes)],
    ];
  } else {
    tiles = [
      ['VIEWS', d.views > 0 ? n(d.views) : 'new'],
      ['LIKES', n(d.likes)],
      ['COMMENTS', n(d.comments)],
      ['LENGTH', d.duration ? clock(d.duration) : '—'],
    ];
  }
  const gap = 12;
  const tw = (872 - gap * (tiles.length - 1)) / tiles.length;
  tiles.forEach(([l, v], i) => tile(c, t, 74 + i * (tw + gap), 366, tw, l, v, i === 0));

  // Numbers on a picture get old, so the picture says when they were true.
  c.textBaseline = 'alphabetic';
  c.fillStyle = t.sub;
  setFont(c, 600, 13, t.family);
  c.textAlign = 'right';
  c.fillText(
    d.state === 'upcoming'
      ? 'On YouTube · your local time is in the message above'
      : `YouTube numbers as of ${now.getUTCDate()} ${MONTHS[now.getUTCMonth()]}, ${hhmm(now)}`,
    946,
    461,
  );
  return canvas.toBuffer('image/png');
}

export async function renderYtMilestone(d: YtMilestoneData, style: RankCardStyle): Promise<Buffer> {
  const H = 432;
  const { canvas, c, t, load } = setup(H, style);
  const views = d.kind === 'views';
  const thumbP = views && d.thumbUrl ? load(d.thumbUrl) : Promise.resolve(null);
  await drawBackground(c, style, load, W, H);
  drawPanel(c, t, 36, 36, 952, 360, 30, false);
  c.save();
  cutPath(c, 36, 36, 952, 360, 30);
  c.clip();
  c.translate(views ? 730 : 800, 216);
  const g = c.createRadialGradient(0, 0, 20, 0, 0, 470);
  g.addColorStop(0, css(t.acc, 0.36));
  g.addColorStop(1, css(t.acc, 0));
  c.fillStyle = g;
  for (let i = 0; i < 18; i++) {
    const a = (i / 18) * Math.PI * 2;
    c.beginPath();
    c.moveTo(0, 0);
    c.lineTo(Math.cos(a) * 470, Math.sin(a) * 470);
    c.lineTo(Math.cos(a + 0.16) * 470, Math.sin(a + 0.16) * 470);
    c.closePath();
    c.fill();
  }
  c.restore();

  badge(c, t, 76, 76, views ? 'VIDEO MILESTONE' : 'CHANNEL MILESTONE', RED, false);
  c.save();
  softShadow(c);
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  const f = fitText(c, `${compact(d.value)}+`, 380, 118, 56, 700, t.family);
  c.fillStyle = '#ffffff';
  c.fillText(f.text, 74, 222);
  setFont(c, 700, 30, t.family);
  c.fillStyle = css(t.acc);
  c.fillText(d.kind, 78, 264);
  setFont(c, 600, 21, t.family);
  c.fillStyle = t.ink;
  const text = views ? cleanName(d.title, 'The video') : `${cleanName(d.creator, 'Creator')}${d.handle ? ` · ${d.handle}` : ''}`;
  wrapText(c, text, views ? 380 : 560, 2).forEach((ln, i) => c.fillText(ln, 78, 312 + i * 29));
  c.restore();
  if (views) screen(c, t, await thumbP, 500, 90, 446, RED);
  else await drawAvatar(c, t, 800, 216, 104, d.avatarUrl, d.creator, load, RED);
  return canvas.toBuffer('image/png');
}
