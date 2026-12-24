import type { SKRSContext2D } from '@napi-rs/canvas';

import { type Rgb, cleanName, css, cutPath, fillSpaced, fitText, fmtInt, setFont, wrapText } from '../cards/card-kit';
import type { RankCardStyle } from '../leveling/rank-card-renderer.service';
import { type ImageLoader, type Theme, drawAvatar, drawBackground, drawPanel, softShadow } from '../leveling/rank-sheet-renderer';
import { badge, screen, setup } from '../youtube/youtube-cards';

const W = 1024;
const L = 76;
const R = W - 76;
const TWITCH: Rgb = { r: 160, g: 104, b: 255 };
const YOUTUBE: Rgb = { r: 255, g: 72, b: 72 };
const UP: Rgb = { r: 110, g: 231, b: 160 };
const DOWN: Rgb = { r: 255, g: 176, b: 120 };
const MEDALS: Rgb[] = [
  { r: 255, g: 214, b: 110 },
  { r: 208, g: 216, b: 230 },
  { r: 224, g: 158, b: 110 },
];

export interface RecapStat {
  label: string;
  value: string;
  /** Change against the week before in percent (Premium); undefined = not shown. */
  delta?: number;
}
export interface WeekRecapData {
  server: string;
  /** "15–21 December" */
  period: string;
  /** Up to four. */
  stats: RecapStat[];
  /** Minutes on Twitch for each of the seven days; empty = no streams, no chart. */
  days: { label: string; min: number }[];
  top: { name: string; avatar: string | null; xp: number }[];
  /** YouTube's own numbers, kept apart from everything else (YouTube's rules). */
  best: { title: string; thumbUrl: string | null; views: number; line: string } | null;
}

function heading(c: SKRSContext2D, t: Theme, text: string, x: number, y: number): void {
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  c.fillStyle = t.sub;
  setFont(c, 700, 14, t.family);
  fillSpaced(c, text, x, y, 2.4, 'left');
}

export const onAir = (min: number): string => (min < 60 ? `${min}m` : `${Math.floor(min / 60)}h${min % 60 ? ` ${min % 60}m` : ''}`);

/** The week of a server on one card, 1024 wide. Rows with nothing to show are left out. */
export async function renderWeekRecap(d: WeekRecapData, style: RankCardStyle, loadAvatar?: ImageLoader): Promise<Buffer> {
  const top = d.top.slice(0, 3);
  const middle = d.days.length > 0 || top.length > 0;
  const videoY = middle ? 610 : 320;
  const H = d.best ? videoY + 250 : middle ? 640 : 340;
  const { canvas, c, t, load } = setup(H, style);
  await drawBackground(c, style, load, W, H);
  drawPanel(c, t, 36, 36, W - 72, H - 72, 30, false);

  // Header
  const bw = badge(c, t, L, 66, 'WEEK IN REVIEW', t.acc, false, t.onAcc);
  c.textAlign = 'left';
  c.fillStyle = t.sub;
  setFont(c, 600, 18, t.family);
  c.fillText(d.period, L + bw + 16, 87);
  c.save();
  softShadow(c);
  c.fillStyle = t.ink;
  const name = fitText(c, cleanName(d.server, 'Your server'), R - L, 46, 24, 700, t.family);
  c.fillText(name.text, L, 150);
  c.restore();

  // Numbers
  const stats = d.stats.slice(0, 4);
  const gap = 14;
  const tw = (R - L - gap * (stats.length - 1)) / stats.length;
  stats.forEach((s, i) => {
    const x = L + i * (tw + gap);
    cutPath(c, x, 176, tw, 92, 12);
    c.fillStyle = i === 0 ? css(t.acc, 0.2) : 'rgba(255,255,255,0.07)';
    c.fill();
    c.strokeStyle = i === 0 ? css(t.acc, 0.75) : 'rgba(255,255,255,0.16)';
    c.lineWidth = 1.5;
    c.stroke();
    c.textAlign = 'left';
    c.fillStyle = t.sub;
    setFont(c, 700, 12, t.family);
    fillSpaced(c, s.label, x + 16, 204, 1.8, 'left');
    let room = tw - 32;
    if (s.delta !== undefined) {
      const text = `${s.delta > 0 ? '+' : ''}${s.delta}%`;
      setFont(c, 700, 16, t.family);
      c.textAlign = 'right';
      c.fillStyle = s.delta > 0 ? css(UP) : s.delta < 0 ? css(DOWN) : t.sub;
      c.fillText(text, x + tw - 14, 246);
      room -= c.measureText(text).width + 10;
      c.textAlign = 'left';
    }
    c.fillStyle = t.ink;
    const v = fitText(c, s.value, room, 34, 16, 700, t.family);
    c.fillText(v.text, x + 16, 248);
  });

  // Hours on air by day
  const split = d.days.length > 0 && top.length > 0;
  const mid = split ? 560 : L;
  if (d.days.length) {
    const base = 520;
    const tall = 128;
    heading(c, t, 'ON AIR ON TWITCH', L, 316);
    const most = Math.max(60, ...d.days.map((x) => x.min));
    const step = ((split ? mid - 26 : R + 14) - L) / d.days.length;
    d.days.forEach((x, i) => {
      const bx = L + i * step;
      const w = step - 14;
      c.textAlign = 'center';
      c.fillStyle = x.min ? t.ink : t.sub;
      setFont(c, 700, 13, t.family);
      c.fillText(x.label, bx + w / 2, base + 26);
      cutPath(c, bx, base - tall, w, tall, 8);
      c.fillStyle = 'rgba(255,255,255,0.06)';
      c.fill();
      if (!x.min) return;
      const h = Math.max(12, (x.min / most) * tall);
      cutPath(c, bx, base - h, w, h, Math.min(8, h / 2));
      c.fillStyle = css(TWITCH, 0.9);
      c.fill();
      c.fillStyle = t.ink;
      c.fillText(fitText(c, onAir(x.min), step + 2, 14, 10, 700, t.family).text, bx + w / 2, base - tall - 10);
    });
  }

  // Most active members
  if (top.length) heading(c, t, 'MOST ACTIVE', mid, 316);
  for (let i = 0; i < top.length; i++) {
    const y = 336 + i * 70;
    cutPath(c, mid, y, R - mid, 60, 10);
    c.fillStyle = 'rgba(255,255,255,0.07)';
    c.fill();
    await drawAvatar(c, t, mid + 40, y + 30, 20, top[i].avatar, top[i].name, loadAvatar ?? load, MEDALS[i]);
    c.textBaseline = 'middle';
    c.textAlign = 'right';
    c.fillStyle = t.sub;
    setFont(c, 700, 17, t.family);
    const xp = `${fmtInt(top[i].xp)} XP`;
    c.fillText(xp, R - 18, y + 31);
    const room = R - mid - 78 - c.measureText(xp).width - 34;
    c.textAlign = 'left';
    c.fillStyle = t.ink;
    const n = fitText(c, cleanName(top[i].name), room, 23, 14, 700, t.family);
    c.fillText(n.text, mid + 78, y + 31);
    c.textBaseline = 'alphabetic';
  }

  // Best video
  if (d.best) {
    const y = videoY;
    const vw = 284;
    screen(c, t, d.best.thumbUrl ? await load(d.best.thumbUrl) : null, L + 4, y, vw, YOUTUBE);
    const x = L + vw + 40;
    heading(c, t, 'BEST VIDEO ON YOUTUBE', x, y + 18);
    c.save();
    softShadow(c);
    c.fillStyle = t.ink;
    setFont(c, 700, 28, t.family);
    const lines = wrapText(c, cleanName(d.best.title, 'New video'), R - x, 2);
    lines.forEach((ln, i) => c.fillText(ln, x, y + 56 + i * 34));
    c.restore();
    c.fillStyle = css(t.acc);
    setFont(c, 700, 24, t.family);
    const views = `${fmtInt(d.best.views)} views`;
    const vy = y + 146;
    c.fillText(views, x, vy);
    const vx = x + c.measureText(views).width + 16;
    c.fillStyle = t.sub;
    c.fillText(fitText(c, d.best.line, R - vx, 17, 12, 600, t.family).text, vx, vy);
  }
  return canvas.toBuffer('image/png');
}
