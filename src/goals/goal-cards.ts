import { createCanvas, type Image, type SKRSContext2D } from '@napi-rs/canvas';

import {
  type Rgb,
  WHITE,
  cleanName,
  clamp,
  css,
  cutPath,
  diamondPath,
  ensureCardFonts,
  fetchImage,
  fillSpaced,
  fitText,
  fmtInt,
  mix,
  setFont,
} from '../cards/card-kit';
import type { RankCardStyle } from '../leveling/rank-card-renderer.service';
import {
  type Theme,
  buildTheme,
  drawAvatar,
  drawBackground,
  drawPanel,
  softShadow,
} from '../leveling/rank-sheet-renderer';

/**
 * Cards of the "Server goals" feature (approved in the goals preview):
 *  - renderGoalCard      /goal            1024×400  ("board": segmented bar + four tiles)
 *  - renderGoalAnnounce  50% / 90% / reached   1024×576  (same language, scaled up; reached = gold frame)
 *  - renderGoalBoard     live board       1024×600  (main goal + the other goals as rows)
 *  - renderGoalHistory   /goal history    1024×600  (reached goals as medals on a line)
 * Colours and font come from the server's rank-card settings.
 */

export interface GoalView {
  name: string;
  /** e.g. "members", "messages", "hours" — empty for manual goals. */
  unit: string;
  value: number;
  target: number;
  /** Values printed on the scale (5 points, start → target). */
  scaleFrom: number;
  deadlineText: string;
  rewardText: string;
  startedText: string;
}

export interface GoalWin {
  closedBy: string | null;
  closerAvatarUrl: string | null;
  nextTarget: number | null;
  tookText: string;
}

export interface GoalHistoryItem {
  name: string;
  /** Short number for the medal, e.g. "100", "25k". */
  medal: string;
  dateText: string;
  tookText: string;
  closedBy: string | null;
}

const GOLD: Rgb = { r: 255, g: 214, b: 110 };
const GOLD_DEEP: Rgb = { r: 233, g: 185, b: 78 };

type Loader = (url: string) => Promise<Image | null>;
function loader(): Loader {
  const cache = new Map<string, Promise<Image | null>>();
  return (url) => {
    let p = cache.get(url);
    if (!p) {
      p = fetchImage(url);
      cache.set(url, p);
    }
    return p;
  };
}

export function shortNum(v: number): string {
  if (v >= 1_000_000) return `${Math.round(v / 100_000) / 10}M`;
  if (v >= 10_000) return `${Math.round(v / 100) / 10}k`;
  return fmtInt(v);
}

const pctOf = (g: GoalView): number => clamp(g.target > 0 ? Math.floor((g.value / g.target) * 100) : 0, 0, 100);

// ── Shared pieces ───────────────────────────────────────────

function tile(
  c: SKRSContext2D,
  t: Theme,
  x: number,
  y: number,
  w: number,
  h: number,
  label: string,
  value: string,
  hot?: Rgb | null,
): void {
  c.save();
  cutPath(c, x, y, w, h, 10);
  c.fillStyle = hot ? css(hot, 0.18) : 'rgba(255,255,255,0.07)';
  c.fill();
  c.strokeStyle = hot ? css(hot) : 'rgba(255,255,255,0.16)';
  c.lineWidth = hot ? 2 : 1;
  c.stroke();
  c.textBaseline = 'alphabetic';
  c.fillStyle = t.sub;
  setFont(c, 700, h > 70 ? 12 : 11, t.family);
  fillSpaced(c, label, x + 16, y + (h > 70 ? 28 : 23), 2.2, 'left');
  const v = fitText(c, value, w - 30, h > 70 ? 23 : 20, 12, 700, t.family);
  c.textAlign = 'left';
  c.fillStyle = t.ink;
  c.fillText(v.text, x + 16, y + h - (h > 70 ? 18 : 14));
  c.restore();
}

/** Skewed segmented bar; `gold` paints lit segments in flat matte gold. */
function segBar(
  c: SKRSContext2D,
  t: Theme,
  x: number,
  y: number,
  w: number,
  h: number,
  pct: number,
  opts: { gap: number; glowLast: boolean; gold: boolean },
): void {
  const n = 20;
  const sw = (w - (n - 1) * opts.gap) / n;
  const lit = Math.round(pct / 5);
  for (let i = 0; i < n; i++) {
    const sx = x + i * (sw + opts.gap);
    const on = i < lit;
    c.save();
    c.transform(1, 0, -0.325, 1, 0.325 * (y + h / 2), 0);
    if (on && opts.glowLast && i === lit - 1) {
      c.shadowColor = css(t.acc);
      c.shadowBlur = 26;
    }
    c.beginPath();
    c.rect(sx, y, sw, h);
    if (on) {
      const g = c.createLinearGradient(0, y, 0, y + h);
      if (opts.gold) {
        g.addColorStop(0, '#FFE9A8');
        g.addColorStop(1, css(GOLD_DEEP));
      } else {
        g.addColorStop(0, css(mix(t.acc2, WHITE, 0.55)));
        g.addColorStop(0.3, css(t.acc2));
        g.addColorStop(1, css(t.acc));
      }
      c.fillStyle = g;
    } else {
      c.fillStyle = t.track;
    }
    c.fill();
    c.shadowColor = 'transparent';
    c.fillStyle = on ? 'rgba(255,255,255,0.45)' : 'rgba(255,255,255,0.07)';
    c.fillRect(sx, y, sw, 2);
    c.restore();
  }
}

function accentDeco(c: SKRSContext2D, acc: Rgb, bottom: number): void {
  const lg = c.createLinearGradient(84, 0, 404, 0);
  lg.addColorStop(0, css(acc));
  lg.addColorStop(1, css(acc, 0));
  c.fillStyle = lg;
  c.fillRect(84, 42, 320, 4);
  c.strokeStyle = css(acc, 0.9);
  c.lineWidth = 3;
  c.beginPath();
  c.moveTo(940, 55.5);
  c.lineTo(968.5, 55.5);
  c.lineTo(968.5, 84);
  c.moveTo(55.5, bottom - 28);
  c.lineTo(55.5, bottom + 0.5);
  c.lineTo(84, bottom + 0.5);
  c.stroke();
}

function chip(c: SKRSContext2D, t: Theme, text: string, right: number, y: number): void {
  setFont(c, 700, 15, t.family);
  let w = 0;
  for (const ch of text) w += c.measureText(ch).width + 2.4;
  w += 26;
  c.save();
  cutPath(c, right - w, y, w, 30, 8);
  const g = c.createLinearGradient(right - w, 0, right, 0);
  g.addColorStop(0, css(t.acc2));
  g.addColorStop(1, css(t.acc));
  c.fillStyle = g;
  c.fill();
  c.fillStyle = t.onAcc;
  c.textBaseline = 'middle';
  fillSpaced(c, text, right - w + 14, y + 16, 2.4, 'left');
  c.restore();
}

function valueLine(c: SKRSContext2D, t: Theme, g: GoalView, x: number, y: number, px: number, maxW: number): void {
  const tail = ` / ${fmtInt(g.target)}${g.unit ? ` ${g.unit}` : ''}`;
  let size = px;
  for (;;) {
    setFont(c, 700, size, t.family);
    const a = c.measureText(fmtInt(g.value)).width;
    setFont(c, 600, Math.round(size * 0.5), t.family);
    const b = c.measureText(tail).width;
    if (a + b <= maxW || size <= 22) break;
    size -= 2;
  }
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  setFont(c, 700, size, t.family);
  c.fillStyle = css(t.acc);
  c.fillText(fmtInt(g.value), x, y);
  const w = c.measureText(fmtInt(g.value)).width;
  setFont(c, 600, Math.round(size * 0.5), t.family);
  c.fillStyle = t.sub;
  c.fillText(tail, x + w, y);
}

function gradText(
  c: SKRSContext2D,
  text: string,
  x: number,
  y: number,
  px: number,
  top: string,
  bottom: string,
  align: 'left' | 'right',
): void {
  const g = c.createLinearGradient(0, y - px * 0.74, 0, y);
  g.addColorStop(0, top);
  g.addColorStop(1, bottom);
  c.save();
  c.shadowColor = 'rgba(0,0,0,0.45)';
  c.shadowBlur = 16;
  c.shadowOffsetY = 6;
  c.textAlign = align;
  c.textBaseline = 'alphabetic';
  c.fillStyle = g;
  c.fillText(text, x, y);
  c.restore();
}

// ── /goal card ──────────────────────────────────────────────

export async function renderGoalCard(g: GoalView, style: RankCardStyle): Promise<Buffer> {
  ensureCardFonts();
  const canvas = createCanvas(1024, 400);
  const c = canvas.getContext('2d');
  const t = buildTheme(style, null);
  await drawBackground(c, style, loader(), 1024, 400);
  drawPanel(c, t, 40, 40, 944, 320, 30, false);
  const p = pctOf(g);

  c.save();
  softShadow(c);
  c.textBaseline = 'alphabetic';
  c.fillStyle = css(t.acc);
  setFont(c, 700, 14, t.family);
  fillSpaced(c, 'SERVER GOAL', 84, 82, 2.8, 'left');
  const title = fitText(c, cleanName(g.name, 'Goal'), 620, 44, 22, 700, t.family);
  c.textAlign = 'left';
  c.fillStyle = t.ink;
  c.fillText(title.text, 82, 128);
  valueLine(c, t, g, 84, 190, 40, 850);
  c.restore();
  chip(c, t, `${p}% DONE`, 940, 62);

  segBar(c, t, 86, 214, 852, 24, p, { gap: 5, glowLast: false, gold: false });
  const left = Math.max(0, g.target - g.value);
  tile(c, t, 84, 264, 204, 62, 'LEFT', left > 0 ? fmtInt(left) : 'done');
  tile(c, t, 300, 264, 204, 62, 'DEADLINE', g.deadlineText);
  tile(c, t, 516, 264, 204, 62, 'REWARD', g.rewardText);
  tile(c, t, 732, 264, 208, 62, 'STARTED', g.startedText);
  return canvas.toBuffer('image/png');
}

// ── Announcements (50% / 90% / reached) ─────────────────────

export async function renderGoalAnnounce(
  g: GoalView,
  kind: 'half' | 'near' | 'win',
  style: RankCardStyle,
  win?: GoalWin | null,
): Promise<Buffer> {
  ensureCardFonts();
  const canvas = createCanvas(1024, 576);
  const c = canvas.getContext('2d');
  const base = buildTheme(style, null);
  const isWin = kind === 'win';
  const t: Theme = isWin ? { ...base, acc: GOLD, acc2: { r: 255, g: 241, b: 184 }, sub: '#FFE9A8', onAcc: '#3a2a06' } : base;
  const load = loader();
  if (isWin && win?.closerAvatarUrl) void load(win.closerAvatarUrl);
  await drawBackground(c, style, load, 1024, 576);
  const p = isWin ? 100 : pctOf(g);

  // soft glow behind the current position
  const gx = 1024 * (isWin ? 0.5 : Math.max(0.2, (p - 4) / 100));
  const glow = c.createRadialGradient(gx, 334, 10, gx, 334, 480);
  glow.addColorStop(0, css(t.acc, isWin ? 0.16 : kind === 'near' ? 0.32 : 0.22));
  glow.addColorStop(1, css(t.acc, 0));
  c.fillStyle = glow;
  c.fillRect(0, 0, 1024, 576);

  drawPanel(c, base, 40, 40, 944, 496, 30, false);
  if (isWin) {
    // thin gold frame
    c.save();
    c.shadowColor = css(GOLD, 0.6);
    c.shadowBlur = 8;
    cutPath(c, 41.5, 41.5, 941, 493, 29);
    c.strokeStyle = css(GOLD);
    c.lineWidth = 2.5;
    c.stroke();
    c.restore();
  }
  accentDeco(c, t.acc, 520);

  c.save();
  softShadow(c);
  c.textBaseline = 'alphabetic';
  c.fillStyle = css(t.acc);
  setFont(c, 700, 14, t.family);
  fillSpaced(
    c,
    isWin ? 'SERVER GOAL' : `SERVER GOAL · ${kind === 'half' ? 'HALFWAY THERE' : 'FINAL STRETCH'}`,
    84,
    84,
    2.8,
    'left',
  );
  c.restore();

  const name = cleanName(g.name, 'Goal');
  if (isWin) {
    setFont(c, 700, 74, t.family);
    gradText(c, 'GOAL REACHED', 80, 160, 74, '#FFF3CC', css(GOLD_DEEP), 'left');
    c.save();
    softShadow(c);
    const title = fitText(c, name, 430, 34, 18, 700, t.family);
    c.textAlign = 'left';
    c.textBaseline = 'alphabetic';
    c.fillStyle = t.ink;
    c.fillText(title.text, 84, 226);
    const tw = c.measureText(title.text).width;
    setFont(c, 600, 22, t.family);
    c.fillStyle = '#FFE9A8';
    c.fillText(`  ·  ${fmtInt(g.target)}${g.unit ? ` ${g.unit}` : ''}`, 84 + tw, 226);
    c.restore();
    if (win?.closerAvatarUrl || win?.closedBy) {
      await drawAvatar(c, t, 892, 148, 52, win.closerAvatarUrl, win.closedBy ?? '?', load, GOLD_DEEP);
    }
  } else {
    c.save();
    softShadow(c);
    const title = fitText(c, name, 520, 60, 26, 700, t.family);
    c.textAlign = 'left';
    c.textBaseline = 'alphabetic';
    c.fillStyle = t.ink;
    c.fillText(title.text, 82, 150);
    c.restore();
    valueLine(c, t, g, 84, 226, 54, 540);
    // giant percent
    setFont(c, 700, 190, t.family);
    const numW = c.measureText(String(p)).width;
    setFont(c, 700, 72, t.family);
    const pw = c.measureText('%').width;
    gradText(c, '%', 944, 216, 72, css(t.acc2), css(t.acc), 'right');
    setFont(c, 700, 190, t.family);
    gradText(c, String(p), 944 - pw - 4, 216, 190, '#ffffff', css(t.acc), 'right');
    void numW;
  }

  segBar(c, t, 100, 300, 840, 46, p, { gap: 7, glowLast: !isWin, gold: isWin });

  // scale with five stops
  c.save();
  c.textAlign = 'center';
  c.textBaseline = 'alphabetic';
  for (let i = 0; i <= 4; i++) {
    const x = 84 + (840 * i) / 4;
    const done = i * 25 <= p;
    diamondPath(c, x, 365, 8);
    c.fillStyle = done ? css(t.acc) : base.track;
    c.fill();
    c.strokeStyle = 'rgba(255,255,255,0.65)';
    c.lineWidth = 2;
    c.stroke();
    setFont(c, 700, 15, t.family);
    c.fillStyle = done ? css(t.acc) : t.sub;
    c.fillText(shortNum(Math.round(g.scaleFrom + ((g.target - g.scaleFrom) * i) / 4)), x, 398);
  }
  c.restore();

  const tx = (i: number): number => 84 + i * 217.3;
  if (isWin) {
    tile(c, t, tx(0), 438, 204, 78, win?.closedBy ? 'CLOSED BY' : 'REACHED', win?.closedBy ? cleanName(win.closedBy) : 'together');
    tile(c, t, tx(1), 438, 204, 78, 'REWARD UNLOCKED', g.rewardText, g.rewardText === '—' ? null : GOLD);
    tile(c, t, tx(2), 438, 204, 78, 'NEXT STOP', win?.nextTarget ? fmtInt(win.nextTarget) : '—');
    tile(c, t, tx(3), 438, 204, 78, 'IT TOOK', win?.tookText ?? '—');
  } else {
    tile(c, t, tx(0), 438, 204, 78, 'LEFT', fmtInt(Math.max(0, g.target - g.value)));
    tile(c, t, tx(1), 438, 204, 78, 'REWARD', g.rewardText, kind === 'near' && g.rewardText !== '—' ? t.acc : null);
    tile(c, t, tx(2), 438, 204, 78, 'DEADLINE', g.deadlineText);
    tile(c, t, tx(3), 438, 204, 78, 'STARTED', g.startedText);
  }
  return canvas.toBuffer('image/png');
}

// ── Live board ──────────────────────────────────────────────

export async function renderGoalBoard(
  main: GoalView,
  others: GoalView[],
  serverName: string,
  style: RankCardStyle,
): Promise<Buffer> {
  ensureCardFonts();
  const canvas = createCanvas(1024, 600);
  const c = canvas.getContext('2d');
  const t = buildTheme(style, null);
  await drawBackground(c, style, loader(), 1024, 600);
  drawPanel(c, t, 40, 40, 944, 520, 30, false);
  const p = pctOf(main);

  c.fillStyle = '#FF4D6D';
  c.beginPath();
  c.arc(92, 82, 6, 0, Math.PI * 2);
  c.fill();
  c.save();
  softShadow(c);
  c.textBaseline = 'alphabetic';
  c.fillStyle = css(t.acc);
  setFont(c, 700, 14, t.family);
  fillSpaced(c, 'LIVE GOALS', 108, 87, 2.8, 'left');
  c.textAlign = 'right';
  c.fillStyle = t.sub;
  const srv = fitText(c, cleanName(serverName, 'Server'), 360, 15, 12, 600, t.family);
  c.fillText(srv.text, 940, 86);
  const title = fitText(c, cleanName(main.name, 'Goal'), 600, 50, 24, 700, t.family);
  c.textAlign = 'left';
  c.fillStyle = t.ink;
  c.fillText(title.text, 82, 146);
  c.restore();
  valueLine(c, t, main, 84, 204, 38, 620);
  setFont(c, 700, 42, t.family);
  const pw = c.measureText('%').width;
  gradText(c, '%', 944, 176, 42, css(t.acc2), css(t.acc), 'right');
  setFont(c, 700, 92, t.family);
  gradText(c, String(p), 944 - pw - 3, 176, 92, '#ffffff', css(t.acc), 'right');

  segBar(c, t, 90, 232, 848, 28, p, { gap: 5, glowLast: false, gold: false });
  tile(c, t, 84, 282, 276, 62, 'LEFT', fmtInt(Math.max(0, main.target - main.value)));
  tile(c, t, 374, 282, 276, 62, 'REWARD', main.rewardText);
  tile(c, t, 664, 282, 276, 62, 'DEADLINE', main.deadlineText);

  others.slice(0, 2).forEach((g, i) => {
    const y = 376 + i * 76;
    const gp = pctOf(g);
    c.save();
    cutPath(c, 84, y, 856, 64, 12);
    c.fillStyle = 'rgba(255,255,255,0.07)';
    c.fill();
    c.strokeStyle = 'rgba(255,255,255,0.14)';
    c.lineWidth = 1;
    c.stroke();
    diamondPath(c, 112, y + 32, 9);
    c.fillStyle = css(t.acc2);
    c.fill();
    c.textBaseline = 'middle';
    const nm = fitText(c, cleanName(g.name, 'Goal'), 250, 22, 14, 700, t.family);
    c.textAlign = 'left';
    c.fillStyle = t.ink;
    c.fillText(nm.text, 134, y + 33);
    const cur = fitText(c, `${shortNum(g.value)} / ${shortNum(g.target)}`, 170, 16, 12, 600, t.family);
    c.fillStyle = t.sub;
    c.fillText(cur.text, 400, y + 33);
    // mini bar
    const bx = 590;
    const bw = 270;
    c.beginPath();
    c.roundRect(bx, y + 26, bw, 12, 6);
    c.fillStyle = t.track;
    c.fill();
    if (gp > 0) {
      c.beginPath();
      c.roundRect(bx, y + 26, Math.max(12, (bw * gp) / 100), 12, 6);
      const bg = c.createLinearGradient(bx, 0, bx + bw, 0);
      bg.addColorStop(0, css(t.acc2));
      bg.addColorStop(1, css(t.acc));
      c.fillStyle = bg;
      c.fill();
    }
    c.textAlign = 'right';
    setFont(c, 700, 22, t.family);
    c.fillStyle = css(t.acc);
    c.fillText(`${gp}%`, 924, y + 33);
    c.restore();
  });
  return canvas.toBuffer('image/png');
}

// ── History ("hall of goals") ───────────────────────────────

export async function renderGoalHistory(
  items: GoalHistoryItem[],
  total: number,
  serverName: string,
  footer: string,
  style: RankCardStyle,
): Promise<Buffer> {
  ensureCardFonts();
  const canvas = createCanvas(1024, 600);
  const c = canvas.getContext('2d');
  const t = buildTheme(style, null);
  await drawBackground(c, style, loader(), 1024, 600);
  drawPanel(c, t, 40, 40, 944, 520, 30, false);

  c.save();
  softShadow(c);
  c.textBaseline = 'alphabetic';
  c.fillStyle = css(t.acc);
  setFont(c, 700, 14, t.family);
  fillSpaced(c, 'HALL OF GOALS', 84, 86, 2.8, 'left');
  c.textAlign = 'right';
  c.fillStyle = t.sub;
  const srv = fitText(c, cleanName(serverName, 'Server'), 300, 17, 12, 600, t.family);
  c.fillText(srv.text, 940, 100);
  c.restore();
  setFont(c, 700, 60, t.family);
  gradText(c, total === 1 ? '1 goal reached' : `${fmtInt(total)} goals reached`, 82, 152, 60, '#ffffff', css(t.acc), 'left');

  const list = items.slice(-5); // oldest → newest, newest on the right
  if (!list.length) {
    c.textAlign = 'center';
    c.fillStyle = t.sub;
    setFont(c, 600, 22, t.family);
    c.fillText('No goals reached yet — the first medal will appear here', 512, 320);
    return canvas.toBuffer('image/png');
  }
  const step = 188;
  const x0 = 512 - ((list.length - 1) * step) / 2;
  const y = 300;
  if (list.length > 1) {
    c.save();
    c.shadowColor = css(t.acc);
    c.shadowBlur = 18;
    const lg = c.createLinearGradient(x0, 0, x0 + step * (list.length - 1), 0);
    lg.addColorStop(0, css(t.acc2));
    lg.addColorStop(1, css(t.acc));
    c.fillStyle = lg;
    c.fillRect(x0, y - 3, step * (list.length - 1), 6);
    c.restore();
  }
  list.forEach((it, i) => {
    const cx = x0 + i * step;
    const last = i === list.length - 1;
    const r = last ? 66 : 52;
    c.save();
    c.shadowColor = css(t.acc);
    c.shadowBlur = last ? 40 : 20;
    const ring = c.createConicGradient(0, cx, y);
    const a = css(t.acc);
    for (const [o, col] of [[0, a], [0.12, '#fff'], [0.25, a], [0.5, css(t.acc2)], [0.62, '#fff'], [0.75, a], [1, a]] as const) ring.addColorStop(o, col);
    c.beginPath();
    c.arc(cx, y, r + 8, 0, Math.PI * 2);
    c.fillStyle = ring;
    c.fill();
    c.restore();
    c.beginPath();
    c.arc(cx, y, r, 0, Math.PI * 2);
    const fg = c.createLinearGradient(0, y - r, 0, y + r);
    fg.addColorStop(0, t.panelHi);
    fg.addColorStop(1, t.panelLo);
    c.fillStyle = '#15121f';
    c.fill();
    c.fillStyle = fg;
    c.fill();
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    const m = fitText(c, it.medal, r * 1.6, last ? 44 : 32, 14, 700, t.family);
    c.fillStyle = css(t.acc);
    c.fillText(m.text, cx, y + 2);
    if (last) {
      c.save();
      cutPath(c, cx - 44, y - 106, 88, 24, 6);
      const lg2 = c.createLinearGradient(cx - 44, 0, cx + 44, 0);
      lg2.addColorStop(0, css(t.acc2));
      lg2.addColorStop(1, css(t.acc));
      c.fillStyle = lg2;
      c.fill();
      c.fillStyle = t.onAcc;
      setFont(c, 700, 12, t.family);
      fillSpaced(c, 'LATEST', cx, y - 93, 2, 'center');
      c.restore();
    }
    c.textBaseline = 'alphabetic';
    const nm = fitText(c, cleanName(it.name, 'Goal'), 176, 19, 12, 700, t.family);
    c.fillStyle = t.ink;
    c.fillText(nm.text, cx, y + 104);
    const d = fitText(c, `${it.dateText} · ${it.tookText}`, 176, 15, 11, 700, t.family);
    c.fillStyle = css(t.acc);
    c.fillText(d.text, cx, y + 130);
    if (it.closedBy) {
      const by = fitText(c, `closed by ${cleanName(it.closedBy)}`, 176, 15, 11, 600, t.family);
      c.fillStyle = t.sub;
      c.fillText(by.text, cx, y + 154);
    }
  });
  if (footer) {
    c.textAlign = 'left';
    c.globalAlpha = 0.8;
    c.fillStyle = t.sub;
    const f = fitText(c, footer, 850, 14, 11, 600, t.family);
    c.fillText(f.text, 84, 528);
    c.globalAlpha = 1;
  }
  return canvas.toBuffer('image/png');
}
