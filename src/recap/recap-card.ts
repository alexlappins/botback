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
const DAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];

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
  /** Minutes on air for Monday … Sunday. */
  days: { twitch: number; youtube: number }[];
  top: { name: string; avatar: string | null; xp: number }[];
  best: { title: string; thumbUrl: string | null; views: number; line: string } | null;
}

function heading(c: SKRSContext2D, t: Theme, text: string, x: number, y: number): void {
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  c.fillStyle = t.sub;
  setFont(c, 700, 14, t.family);
  fillSpaced(c, text, x, y, 2.4, 'left');
}

const onAir = (min: number): string => (min < 60 ? `${min}m` : `${Math.floor(min / 60)}h${min % 60 ? ` ${min % 60}m` : ''}`);

/** The week of a server on one card, 1024 wide; the video row is left out when there was no video. */
export async function renderWeekRecap(d: WeekRecapData, style: RankCardStyle, loadAvatar?: ImageLoader): Promise<Buffer> {
  const H = d.best ? 860 : 640;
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
  const mid = 560;
  const base = 520;
  const tall = 128;
  heading(c, t, 'ON AIR', L, 316);
  const both = d.days.some((x) => x.twitch) && d.days.some((x) => x.youtube);
  if (both) {
    let lx = L + 96;
    for (const [col, label] of [[TWITCH, 'Twitch'], [YOUTUBE, 'YouTube']] as [Rgb, string][]) {
      c.fillStyle = css(col);
      c.beginPath();
      c.arc(lx, 311, 5, 0, Math.PI * 2);
      c.fill();
      c.fillStyle = t.sub;
      setFont(c, 600, 14, t.family);
      c.fillText(label, lx + 11, 316);
      lx += 30 + c.measureText(label).width;
    }
  }
  const most = Math.max(60, ...d.days.map((x) => x.twitch + x.youtube));
  const step = (mid - 40 - L) / 7;
  d.days.forEach((x, i) => {
    const bx = L + i * step;
    const w = step - 14;
    const total = x.twitch + x.youtube;
    c.textAlign = 'center';
    c.fillStyle = total ? t.ink : t.sub;
    setFont(c, 700, 13, t.family);
    c.fillText(DAYS[i], bx + w / 2, base + 26);
    cutPath(c, bx, base - tall, w, tall, 8);
    c.fillStyle = 'rgba(255,255,255,0.06)';
    c.fill();
    if (!total) return;
    const h = Math.max(12, (total / most) * tall);
    c.save();
    cutPath(c, bx, base - h, w, h, Math.min(8, h / 2));
    c.clip();
    const yh = (x.youtube / total) * h;
    c.fillStyle = css(TWITCH, 0.9);
    c.fillRect(bx, base - h, w, h - yh);
    c.fillStyle = css(YOUTUBE, 0.9);
    c.fillRect(bx, base - yh, w, yh);
    c.restore();
    c.fillStyle = t.ink;
    const label = fitText(c, onAir(total), step + 2, 14, 10, 700, t.family);
    c.fillText(label.text, bx + w / 2, base - tall - 10);
  });

  // Most active members
  heading(c, t, 'MOST ACTIVE', mid, 316);
  const top = d.top.slice(0, 3);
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
    const y = 610;
    const vw = 284;
    screen(c, t, d.best.thumbUrl ? await load(d.best.thumbUrl) : null, L + 4, y, vw, YOUTUBE);
    const x = L + vw + 40;
    heading(c, t, 'BEST VIDEO', x, y + 18);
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
