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
import { clock, compact } from './tiktok.util';

/**
 * TikTok cards, all in the server's own rank-card colours:
 *  - video:     new video; its numbers and the views line keep moving after posting
 *  - milestone: a video or the account crossed a round number
 *  - recap:     the week in one picture
 */

const CYAN: Rgb = { r: 37, g: 244, b: 238 };
const PINK: Rgb = { r: 254, g: 44, b: 85 };

/** [seconds since publishing, views] */
export type ViewPoint = [number, number];

export interface VideoCardData {
  creator: string;
  username: string;
  avatarUrl: string | null;
  title: string;
  coverUrl: string | null;
  duration: number;
  views: number;
  likes: number;
  comments: number;
  shares: number;
  history: ViewPoint[];
  /** "just now", "3 h", "72 h" — how long the video has been out. */
  ageText: string;
  /** false: the card is a snapshot and will not be refreshed (free plan or switched off). */
  growing: boolean;
}
export interface MilestoneCardData {
  kind: 'views' | 'followers';
  value: number;
  creator: string;
  username: string;
  avatarUrl: string | null;
  coverUrl: string | null;
  /** views: caption of the video; followers: ignored */
  title: string;
  /** "in 3 days" / "next stop 50K" */
  note: string;
}
export interface RecapCardData {
  creator: string;
  username: string;
  avatarUrl: string | null;
  rangeText: string;
  videos: string;
  views: number;
  likes: number;
  followers: number;
  followersGained: number | null;
  best: { title: string; coverUrl: string | null; views: number } | null;
}

function setup(W: number, H: number, style: RankCardStyle) {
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

/** The video as a phone screen: tilted, with the cyan/pink double edge. */
function phone(c: SKRSContext2D, t: Theme, img: Image | null, cx: number, cy: number, w: number, tilt: number, duration: number | null): void {
  const h = (w * 16) / 9;
  c.save();
  c.translate(cx, cy);
  c.rotate((tilt * Math.PI) / 180);
  const x = -w / 2;
  const y = -h / 2;
  for (const [dx, col] of [
    [-7, CYAN],
    [7, PINK],
  ] as const) {
    c.save();
    c.shadowColor = css(col, 0.55);
    c.shadowBlur = 22;
    roundRectPath(c, x + dx, y + dx * 0.6, w, h, 24);
    c.fillStyle = css(col);
    c.fill();
    c.restore();
  }
  roundRectPath(c, x - 2, y - 2, w + 4, h + 4, 25);
  c.fillStyle = '#08070d';
  c.fill();
  c.save();
  roundRectPath(c, x + 4, y + 4, w - 8, h - 8, 20);
  c.clip();
  if (img) drawCover(c, img, x + 4, y + 4, w - 8, h - 8);
  else {
    const g = c.createLinearGradient(x, y, x + w, y + h);
    g.addColorStop(0, css(t.acc, 0.9));
    g.addColorStop(1, css(t.acc2, 0.35));
    c.fillStyle = '#14121f';
    c.fillRect(x, y, w, h);
    c.fillStyle = g;
    c.fillRect(x, y, w, h);
  }
  const shade = c.createLinearGradient(0, y + h * 0.66, 0, y + h);
  shade.addColorStop(0, 'rgba(0,0,0,0)');
  shade.addColorStop(1, 'rgba(0,0,0,0.6)');
  c.fillStyle = shade;
  c.fillRect(x, y + h * 0.66, w, h * 0.34);
  c.restore();

  // Play button
  const r = w * 0.135;
  c.beginPath();
  c.arc(0, 0, r, 0, Math.PI * 2);
  c.fillStyle = 'rgba(10,8,18,0.5)';
  c.fill();
  c.strokeStyle = 'rgba(255,255,255,0.85)';
  c.lineWidth = 3;
  c.stroke();
  c.beginPath();
  c.moveTo(-r * 0.3, -r * 0.45);
  c.lineTo(r * 0.52, 0);
  c.lineTo(-r * 0.3, r * 0.45);
  c.closePath();
  c.fillStyle = '#ffffff';
  c.fill();

  if (duration && duration > 0) {
    setFont(c, 700, 17, t.family);
    const label = clock(duration);
    const lw = c.measureText(label).width + 18;
    roundRectPath(c, x + w - 16 - lw, y + h - 44, lw, 28, 9);
    c.fillStyle = 'rgba(8,7,13,0.72)';
    c.fill();
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillStyle = '#ffffff';
    c.fillText(label, x + w - 16 - lw / 2, y + h - 29);
    c.textBaseline = 'alphabetic';
  }
  c.restore();
}

/** Small pill with the double-colour edge ("NEW ON TIKTOK"). Returns its width. */
function badge(c: SKRSContext2D, t: Theme, x: number, y: number, text: string): number {
  setFont(c, 700, 15, t.family);
  let w = 28;
  for (const ch of text) w += c.measureText(ch).width + 2;
  for (const [d, col] of [
    [-3, CYAN],
    [3, PINK],
  ] as const) {
    cutPath(c, x + d, y + d * 0.5, w, 30, 8);
    c.fillStyle = css(col);
    c.fill();
  }
  cutPath(c, x, y, w, 30, 8);
  c.fillStyle = '#0c0a14';
  c.fill();
  c.fillStyle = '#ffffff';
  c.textBaseline = 'middle';
  fillSpaced(c, text, x + 14, y + 16, 2, 'left');
  c.textBaseline = 'alphabetic';
  return w;
}

function creatorLine(c: SKRSContext2D, t: Theme, x: number, y: number, maxW: number, creator: string, username: string): void {
  c.save();
  softShadow(c);
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  const n = fitText(c, cleanName(creator, 'Creator'), maxW, 38, 20, 700, t.family);
  c.fillStyle = t.ink;
  c.fillText(n.text, x, y);
  if (username) {
    const u = fitText(c, `@${username}`, maxW, 18, 13, 600, t.family);
    c.fillStyle = t.sub;
    c.fillText(u.text, x, y + 27);
  }
  c.restore();
}

function tile(c: SKRSContext2D, t: Theme, x: number, y: number, w: number, label: string, value: string, hot = false, h = 70): void {
  c.save();
  cutPath(c, x, y, w, h, 10);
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
  c.fillText(v.text, x + 14, y + h - 15);
  c.restore();
}

/** Growth of views since publishing. With fewer than two real points it says so instead of inventing a line. */
function pulse(c: SKRSContext2D, t: Theme, x: number, y: number, w: number, h: number, d: VideoCardData): void {
  c.save();
  cutPath(c, x, y, w, h, 10);
  c.fillStyle = 'rgba(0,0,0,0.26)';
  c.fill();
  c.strokeStyle = 'rgba(255,255,255,0.14)';
  c.lineWidth = 1;
  c.stroke();
  c.textBaseline = 'alphabetic';
  c.fillStyle = t.sub;
  setFont(c, 700, 12, t.family);
  fillSpaced(c, d.growing || d.history.length > 1 ? 'VIEWS SINCE POSTING' : 'JUST POSTED', x + 14, y + 24, 2, 'left');
  c.textAlign = 'right';
  setFont(c, 600, 14, t.family);
  c.fillText(d.ageText, x + w - 14, y + 24);

  const px = x + 14;
  const pw = w - 28;
  const y0 = y + h - 14;
  const ph = h - 54;
  const pts = d.history.filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
  const last = pts[pts.length - 1];
  if (pts.length < 2 || !last || last[1] <= 0 || last[0] <= 0) {
    c.textAlign = 'left';
    c.fillStyle = t.ink;
    setFont(c, 600, 17, t.family);
    c.fillText(d.growing ? 'Just posted. This line grows as people watch.' : 'Fresh from TikTok. Press play to watch it.', px, y + h - 28);
    c.restore();
    return;
  }
  const maxX = last[0];
  const maxY = Math.max(...pts.map((p) => p[1]));
  const at = (p: ViewPoint): [number, number] => [px + (p[0] / maxX) * (pw - 8), y0 - (p[1] / maxY) * ph];
  const line: [number, number][] = [[px, y0], ...pts.map(at)];
  const g = c.createLinearGradient(0, y0 - ph, 0, y0);
  g.addColorStop(0, css(t.acc, 0.55));
  g.addColorStop(1, css(t.acc, 0.03));
  c.beginPath();
  c.moveTo(line[0][0], y0);
  for (const [a, b] of line) c.lineTo(a, b);
  c.lineTo(line[line.length - 1][0], y0);
  c.closePath();
  c.fillStyle = g;
  c.fill();
  c.beginPath();
  line.forEach(([a, b], i) => (i ? c.lineTo(a, b) : c.moveTo(a, b)));
  c.strokeStyle = css(t.acc);
  c.lineWidth = 4;
  c.lineJoin = 'round';
  c.lineCap = 'round';
  c.stroke();
  const [ex, ey] = line[line.length - 1];
  c.shadowColor = css(t.acc);
  c.shadowBlur = 14;
  c.beginPath();
  c.arc(ex, ey, 6, 0, Math.PI * 2);
  c.fillStyle = '#ffffff';
  c.fill();
  c.restore();
}

export async function renderVideoCard(d: VideoCardData, style: RankCardStyle): Promise<Buffer> {
  const W = 1024;
  const H = 576;
  const { canvas, c, t, load } = setup(W, H, style);
  const coverP = d.coverUrl ? load(d.coverUrl) : Promise.resolve(null);
  await drawBackground(c, style, load, W, H);
  drawPanel(c, t, 36, 40, 952, 496, 30, false);

  await drawAvatar(c, t, 122, 128, 44, d.avatarUrl, d.creator, load, PINK);
  badge(c, t, 190, 66, 'NEW ON TIKTOK');
  creatorLine(c, t, 190, 138, 440, d.creator, d.username);

  c.save();
  softShadow(c);
  c.textAlign = 'left';
  setFont(c, 600, 25, t.family);
  const lines = wrapText(c, cleanName(d.title, 'A new video is out'), 560, 2);
  c.fillStyle = t.ink;
  lines.forEach((ln, i) => c.fillText(ln, 72, (lines.length === 1 ? 232 : 218) + i * 33));
  c.restore();

  const fresh = d.views <= 0;
  const tx = (i: number): number => 72 + i * 143;
  tile(c, t, tx(0), 276, 133, 'VIEWS', fresh ? 'new' : compact(d.views), true);
  tile(c, t, tx(1), 276, 133, 'LIKES', compact(d.likes));
  tile(c, t, tx(2), 276, 133, 'COMMENTS', compact(d.comments));
  tile(c, t, tx(3), 276, 133, 'SHARES', compact(d.shares));
  pulse(c, t, 72, 362, 562, 138, d);
  phone(c, t, await coverP, 812, 288, 254, 4, d.duration);
  return canvas.toBuffer('image/png');
}

function rays(c: SKRSContext2D, cx: number, cy: number, R: number, col: Rgb): void {
  c.save();
  c.translate(cx, cy);
  const g = c.createRadialGradient(0, 0, 20, 0, 0, R);
  g.addColorStop(0, css(col, 0.34));
  g.addColorStop(1, css(col, 0));
  c.fillStyle = g;
  for (let i = 0; i < 18; i++) {
    const a = (i / 18) * Math.PI * 2;
    c.beginPath();
    c.moveTo(0, 0);
    c.lineTo(Math.cos(a) * R, Math.sin(a) * R);
    c.lineTo(Math.cos(a + 0.16) * R, Math.sin(a + 0.16) * R);
    c.closePath();
    c.fill();
  }
  c.restore();
}

/** Big number with the cyan/pink offset behind it. */
function glitch(c: SKRSContext2D, t: Theme, text: string, x: number, y: number, maxW: number, px: number): number {
  c.save();
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  const f = fitText(c, text, maxW, px, 60, 700, t.family);
  const d = Math.max(3, f.px * 0.035);
  c.fillStyle = css(CYAN);
  c.fillText(f.text, x - d, y - d * 0.5);
  c.fillStyle = css(PINK);
  c.fillText(f.text, x + d, y + d * 0.5);
  c.fillStyle = '#ffffff';
  c.fillText(f.text, x, y);
  const w = c.measureText(f.text).width;
  c.restore();
  return w;
}

export async function renderMilestoneCard(d: MilestoneCardData, style: RankCardStyle): Promise<Buffer> {
  const W = 1024;
  const H = 448;
  const { canvas, c, t, load } = setup(W, H, style);
  const views = d.kind === 'views';
  const coverP = views && d.coverUrl ? load(d.coverUrl) : Promise.resolve(null);
  await drawBackground(c, style, load, W, H);
  drawPanel(c, t, 36, 36, 952, 376, 30, false);
  c.save();
  cutPath(c, 36, 36, 952, 376, 30);
  c.clip();
  rays(c, views ? 830 : 812, 224, 460, t.acc);
  c.restore();

  badge(c, t, 76, 76, views ? 'VIDEO MILESTONE' : 'FOLLOWER MILESTONE');
  const w = glitch(c, t, compact(d.value), 74, 226, 400, 132);
  setFont(c, 700, 34, t.family);
  c.textAlign = 'left';
  c.fillStyle = t.ink;
  c.fillText(d.kind, 74 + w + 22, 226);

  c.save();
  softShadow(c);
  setFont(c, 600, 23, t.family);
  const who = `${cleanName(d.creator, 'Creator')}${d.username ? ` · @${d.username}` : ''}`;
  const text = views ? cleanName(d.title, 'The video') : who;
  c.fillStyle = t.ink;
  wrapText(c, text, 560, 2).forEach((ln, i) => c.fillText(ln, 76, 278 + i * 31));
  c.restore();
  cutPath(c, 76, 336, 330, 44, 9);
  c.fillStyle = css(t.acc, 0.2);
  c.fill();
  c.strokeStyle = css(t.acc, 0.75);
  c.lineWidth = 1.5;
  c.stroke();
  const n = fitText(c, d.note, 300, 19, 13, 700, t.family);
  c.fillStyle = t.ink;
  c.textBaseline = 'middle';
  c.fillText(n.text, 92, 359);
  c.textBaseline = 'alphabetic';

  if (views) phone(c, t, await coverP, 830, 224, 190, 5, null);
  else await drawAvatar(c, t, 812, 224, 108, d.avatarUrl, d.creator, load, PINK);
  return canvas.toBuffer('image/png');
}

export async function renderRecapCard(d: RecapCardData, style: RankCardStyle): Promise<Buffer> {
  const W = 1024;
  const H = 512;
  const { canvas, c, t, load } = setup(W, H, style);
  const coverP = d.best?.coverUrl ? load(d.best.coverUrl) : Promise.resolve(null);
  await drawBackground(c, style, load, W, H);
  drawPanel(c, t, 36, 36, 952, 440, 30, false);
  await drawAvatar(c, t, 122, 124, 44, d.avatarUrl, d.creator, load, PINK);
  const bw = badge(c, t, 190, 62, 'TIKTOK WEEK');
  setFont(c, 600, 16, t.family);
  c.textAlign = 'left';
  c.fillStyle = t.sub;
  c.fillText(d.rangeText, 190 + bw + 18, 83);
  creatorLine(c, t, 190, 134, 440, d.creator, d.username);

  const gained = d.followersGained;
  const tw = 276;
  tile(c, t, 72, 196, tw, 'VIEWS ON NEW VIDEOS', compact(d.views), true, 84);
  tile(c, t, 72 + tw + 12, 196, tw, 'NEW FOLLOWERS', gained === null ? '—' : `${gained < 0 ? '−' : '+'}${compact(Math.abs(gained))}`, false, 84);
  tile(c, t, 72, 292, 180, 'VIDEOS', d.videos);
  tile(c, t, 264, 292, 180, 'LIKES', compact(d.likes));
  tile(c, t, 456, 292, 180, 'FOLLOWERS', compact(d.followers));

  if (d.best) {
    c.fillStyle = t.sub;
    setFont(c, 700, 12, t.family);
    c.textBaseline = 'alphabetic';
    fillSpaced(c, `BEST OF THE WEEK · ${compact(d.best.views).toUpperCase()} VIEWS`, 72, 398, 2, 'left');
    c.textAlign = 'left';
    c.fillStyle = t.ink;
    setFont(c, 600, 21, t.family);
    wrapText(c, cleanName(d.best.title, 'Untitled video'), 560, 1).forEach((ln) => c.fillText(ln, 72, 430));
    phone(c, t, await coverP, 822, 256, 218, 4, null);
  } else {
    setFont(c, 600, 21, t.family);
    c.textAlign = 'left';
    c.fillStyle = t.ink;
    c.fillText('No new videos this week.', 72, 420);
    await drawAvatar(c, t, 822, 256, 100, d.avatarUrl, d.creator, load, PINK);
  }
  return canvas.toBuffer('image/png');
}
