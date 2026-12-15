import { createCanvas, type SKRSContext2D } from '@napi-rs/canvas';

import {
  type Rgb,
  cleanName,
  css,
  cutPath,
  diamondPath,
  ensureCardFonts,
  fillSpaced,
  fitText,
  fmtInt,
  setFont,
} from '../cards/card-kit';
import type { RankCardStyle } from './rank-card-renderer.service';
import {
  type ImageLoader,
  type Theme,
  buildTheme,
  drawAvatar,
  drawBackground,
  drawPanel,
  softShadow,
} from './rank-sheet-renderer';

/**
 * Leaderboard image, 1024×600 — the approved "Champion" design
 * (project doc claude/leaderboard-card-spec.md). Page 1: first place as a
 * hero on the left, places 2–10 as rows on the right. Later pages: ten rows
 * on the right and the requester's own standing on the left.
 */

export interface LeaderboardEntry {
  place: number;
  name: string;
  avatarUrl: string | null;
  level: number;
  xp: bigint;
  isRequester: boolean;
}

export interface LeaderboardCardData {
  scope: 'all' | 'monthly';
  page: number;
  totalPages: number;
  serverName: string;
  rankedMembers: number;
  /** Rows of this page, in order. On page 1 the first one is the champion. */
  entries: LeaderboardEntry[];
  /** The member who ran the command — shown when they are not on this page. */
  requester: LeaderboardEntry | null;
}

const W = 1024;
const H = 600;
const PX = 40;
const PY = 40;
const PW = 944;
const PH = 520;
const CUT = 30;
const LCX = 236; // left column centre
const RX = 432; // rows left
const RW = 520;

const GOLD: Rgb = { r: 255, g: 214, b: 110 };
const SILVER: Rgb = { r: 205, g: 214, b: 228 };
const BRONZE: Rgb = { r: 214, g: 150, b: 96 };

export async function renderLeaderboardCard(
  data: LeaderboardCardData,
  style: RankCardStyle,
  load: ImageLoader,
): Promise<Buffer> {
  ensureCardFonts();
  const canvas = createCanvas(W, H);
  const c = canvas.getContext('2d');
  const t = buildTheme(style, null);

  await drawBackground(c, style, load, W, H);
  drawPanel(c, t, PX, PY, PW, PH, CUT, false);

  // Header label
  c.save();
  softShadow(c);
  c.fillStyle = css(t.acc);
  c.textBaseline = 'alphabetic';
  setFont(c, 700, 15, t.family);
  fillSpaced(c, `LEADERBOARD  ·  ${data.scope === 'monthly' ? 'THIS MONTH' : 'ALL-TIME'}`, 72, 86, 2.6, 'left');
  c.restore();

  // Divider
  const dg = c.createLinearGradient(0, 72, 0, 528);
  dg.addColorStop(0, 'rgba(255,255,255,0)');
  dg.addColorStop(0.5, 'rgba(255,255,255,0.3)');
  dg.addColorStop(1, 'rgba(255,255,255,0)');
  c.fillStyle = dg;
  c.fillRect(413, 72, 2, 456);

  const champion = data.page === 1 && data.entries.length > 0 && data.entries[0].place === 1;
  const rows = champion ? data.entries.slice(1) : data.entries;
  const onPage = data.entries.some((e) => e.isRequester);

  if (champion) {
    await drawHero(c, t, data.entries[0], 'CHAMPION', GOLD, true, load);
    if (data.requester && !onPage) drawYouLine(c, t, data.requester);
  } else if (data.requester) {
    await drawHero(c, t, data.requester, 'YOUR STANDING', t.acc, false, load);
  } else {
    drawRange(c, t, data);
  }

  drawFooter(c, t, data);
  await drawRows(c, t, rows, champion ? 9 : 10, load);

  return canvas.toBuffer('image/png');
}

async function drawHero(
  c: SKRSContext2D,
  t: Theme,
  e: LeaderboardEntry,
  caption: string,
  ring: Rgb,
  crown: boolean,
  load: ImageLoader,
): Promise<void> {
  const cy = 222;
  // soft glow behind the avatar
  const glow = c.createRadialGradient(LCX, cy, 40, LCX, cy, 170);
  glow.addColorStop(0, css(ring, 0.22));
  glow.addColorStop(1, css(ring, 0));
  c.fillStyle = glow;
  c.fillRect(LCX - 170, cy - 170, 340, 340);

  await drawAvatar(c, t, LCX, cy, 90, e.avatarUrl, e.name, load, ring);

  // Place marker above the avatar
  c.save();
  c.shadowColor = 'rgba(0,0,0,0.5)';
  c.shadowBlur = 10;
  c.shadowOffsetY = 4;
  const my = cy - 98;
  const label = crown ? '1' : `#${e.place}`;
  if (crown) {
    diamondPath(c, LCX, my, 26);
    const g = c.createLinearGradient(0, my - 26, 0, my + 26);
    g.addColorStop(0, '#FFF1BF');
    g.addColorStop(1, css(GOLD));
    c.fillStyle = g;
    c.fill();
    c.restore();
    c.save();
    c.fillStyle = '#3a2a06';
    setFont(c, 700, 24, t.family);
  } else {
    setFont(c, 700, 22, t.family);
    const w = Math.max(64, c.measureText(label).width + 30);
    cutPath(c, LCX - w / 2, my - 18, w, 36, 9);
    const g = c.createLinearGradient(LCX - w / 2, 0, LCX + w / 2, 0);
    g.addColorStop(0, css(t.acc2));
    g.addColorStop(1, css(t.acc));
    c.fillStyle = g;
    c.fill();
    c.restore();
    c.save();
    c.fillStyle = t.onAcc;
    setFont(c, 700, 22, t.family);
  }
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillText(label, LCX, my + 1);
  c.restore();

  c.save();
  softShadow(c);
  c.textBaseline = 'alphabetic';
  c.fillStyle = css(ring);
  setFont(c, 700, 15, t.family);
  fillSpaced(c, caption, LCX, 356, 4, 'center');

  const name = fitText(c, cleanName(e.name), 320, 44, 22, 700, t.family);
  c.textAlign = 'center';
  c.fillStyle = t.ink;
  c.fillText(name.text, LCX, 402);

  setFont(c, 600, 20, t.family);
  c.fillStyle = t.sub;
  c.fillText(`LVL ${e.level}  ·  ${xpText(e.xp)} XP`, LCX, 438);
  c.restore();
}

/** Page 1, requester below the top ten: one quiet line under the champion. */
function drawYouLine(c: SKRSContext2D, t: Theme, me: LeaderboardEntry): void {
  const w = 300;
  const x = LCX - w / 2;
  const y = 462;
  c.save();
  cutPath(c, x, y, w, 36, 9);
  c.fillStyle = css(t.acc, 0.16);
  c.fill();
  c.strokeStyle = css(t.acc, 0.6);
  c.lineWidth = 1.5;
  c.stroke();
  c.textBaseline = 'middle';
  c.textAlign = 'center';
  c.fillStyle = t.ink;
  setFont(c, 700, 16, t.family);
  c.fillText(`YOU  ·  #${fmtInt(me.place)}  ·  LVL ${me.level}`, LCX, y + 19);
  c.restore();
}

/** Later pages when the requester has no XP yet: show which places this page covers. */
function drawRange(c: SKRSContext2D, t: Theme, data: LeaderboardCardData): void {
  const first = data.entries[0]?.place ?? (data.page - 1) * 10 + 1;
  const last = data.entries[data.entries.length - 1]?.place ?? first;
  c.save();
  softShadow(c);
  c.textAlign = 'center';
  c.textBaseline = 'alphabetic';
  c.fillStyle = t.sub;
  setFont(c, 700, 15, t.family);
  fillSpaced(c, 'PLACES', LCX, 250, 4, 'center');
  const text = `${first}–${last}`;
  const f = fitText(c, text, 300, 84, 40, 700, t.family);
  const g = c.createLinearGradient(0, 270, 0, 340);
  g.addColorStop(0, css(t.acc2));
  g.addColorStop(1, css(t.acc));
  c.fillStyle = g;
  c.fillText(f.text, LCX, 336);
  c.restore();
}

function drawFooter(c: SKRSContext2D, t: Theme, data: LeaderboardCardData): void {
  c.save();
  c.textAlign = 'center';
  c.textBaseline = 'alphabetic';
  c.globalAlpha = 0.85;
  c.fillStyle = t.sub;
  const members = `${fmtInt(data.rankedMembers)} ranked`;
  const pageTxt = data.totalPages > 1 ? `  ·  page ${data.page}/${data.totalPages}` : '';
  setFont(c, 600, 14, t.family);
  const tail = `  ·  ${members}${pageTxt}`;
  const tailW = c.measureText(tail).width;
  const server = fitText(c, cleanName(data.serverName, 'Server'), 330 - tailW, 14, 12, 600, t.family);
  setFont(c, 600, 14, t.family);
  c.fillText(server.text + tail, LCX, 536);
  c.restore();
}

async function drawRows(
  c: SKRSContext2D,
  t: Theme,
  rows: LeaderboardEntry[],
  slots: number,
  load: ImageLoader,
): Promise<void> {
  const h = slots === 9 ? 44 : 40;
  const step = slots === 9 ? 52 : 46.4;
  const y0 = 72;

  if (!rows.length) {
    c.save();
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillStyle = t.sub;
    c.globalAlpha = 0.8;
    setFont(c, 600, 18, t.family);
    c.fillText('No one else is ranked yet', RX + RW / 2, 300);
    c.restore();
    return;
  }

  // Avatars are fetched together, drawn in order.
  const images = await Promise.all(
    rows.slice(0, slots).map((r) => (r.avatarUrl ? load(r.avatarUrl).catch(() => null) : Promise.resolve(null))),
  );

  rows.slice(0, slots).forEach((r, i) => {
    const y = Math.round(y0 + i * step);
    const mid = y + h / 2;

    c.save();
    cutPath(c, RX, y, RW, h, 10);
    if (r.isRequester) {
      const g = c.createLinearGradient(RX, 0, RX + RW, 0);
      g.addColorStop(0, css(t.acc, 0.5));
      g.addColorStop(1, css(t.acc2, 0.16));
      c.fillStyle = g;
      c.fill();
      c.strokeStyle = css(t.acc, 0.9);
      c.lineWidth = 1.5;
      c.stroke();
    } else {
      c.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.075)' : 'rgba(255,255,255,0.045)';
      c.fill();
    }
    c.restore();

    // Silver / bronze stripe
    const medal = r.place === 2 ? SILVER : r.place === 3 ? BRONZE : null;
    if (medal) {
      c.fillStyle = css(medal);
      c.fillRect(RX, y + 10, 4, h - 10);
    }

    c.save();
    c.textBaseline = 'middle';

    // Place
    c.textAlign = 'center';
    c.fillStyle = medal ? css(medal) : t.sub;
    const placeTxt = String(r.place);
    setFont(c, 700, placeTxt.length > 3 ? 14 : 18, t.family);
    c.fillText(placeTxt, RX + 34, mid + 1);

    // Avatar
    const ax = RX + 82;
    const ar = h / 2 - 6;
    const img = images[i];
    c.save();
    c.beginPath();
    c.arc(ax, mid, ar, 0, Math.PI * 2);
    c.closePath();
    if (img) {
      c.clip();
      c.drawImage(img, ax - ar, mid - ar, ar * 2, ar * 2);
    } else {
      c.fillStyle = css(t.acc, 0.55);
      c.fill();
      c.fillStyle = '#ffffff';
      c.textAlign = 'center';
      setFont(c, 700, Math.round(ar), t.family);
      c.fillText(Array.from(cleanName(r.name, '?'))[0].toUpperCase(), ax, mid + 1);
    }
    c.restore();
    c.beginPath();
    c.arc(ax, mid, ar + 1, 0, Math.PI * 2);
    c.strokeStyle = 'rgba(255,255,255,0.4)';
    c.lineWidth = 1.5;
    c.stroke();

    // XP (right), level, then name takes what is left
    c.textAlign = 'right';
    setFont(c, 700, 17, t.family);
    c.fillStyle = t.ink;
    const xp = `${xpText(r.xp)} XP`;
    c.fillText(xp, RX + RW - 18, mid + 1);

    setFont(c, 600, 15, t.family);
    c.fillStyle = t.sub;
    c.fillText(`LVL ${r.level}`, RX + RW - 150, mid + 1);

    c.textAlign = 'left';
    const name = fitText(c, cleanName(r.name), 196, 19, 13, 700, t.family);
    c.fillStyle = t.ink;
    c.fillText(name.text, RX + 108, mid + 1);
    c.restore();
  });
}

function xpText(v: bigint): string {
  if (v < 10_000_000n) return fmtInt(v);
  const units: Array<[bigint, string]> = [
    [1_000_000_000_000n, 'T'],
    [1_000_000_000n, 'B'],
    [1_000_000n, 'M'],
  ];
  for (const [div, suffix] of units) {
    if (v >= div) {
      const n = Number((v * 10n) / div) / 10;
      return `${n >= 100 ? Math.round(n) : n}${suffix}`;
    }
  }
  return fmtInt(v);
}
