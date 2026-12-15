import { createCanvas, type Image, type SKRSContext2D } from '@napi-rs/canvas';

import {
  BLACK,
  WHITE,
  type Rgb,
  clamp,
  cleanName,
  css,
  cutPath,
  diamondPath,
  drawCover,
  ensureCardFonts,
  fillSpaced,
  fitText,
  fmtInt,
  fontFamily,
  luminance,
  mix,
  parseColor,
  setFont,
} from '../cards/card-kit';
import { MAX_LEVEL } from './level-formula';
import type { RankCardData, RankCardStyle } from './rank-card-renderer.service';

/**
 * "Character sheet" rank card, 1024×400 — the approved N1/P2 design
 * (see project doc claude/rank-card-spec.md). Structure is fixed; colours,
 * font and background come from the server's existing rank-card settings so
 * it looks right with no artwork at all.
 */

export const SHEET_W = 1024;
export const SHEET_H = 400;

const PX = 40; // panel left
const PY = 40; // panel top
const PW = 944;
const PH = 320;
const CUT = 30;
const TX = 338; // text column left
const RIGHT = 952; // content right edge

export interface Theme {
  family: string;
  ink: string;
  sub: string;
  acc: Rgb;
  acc2: Rgb;
  rank: Rgb;
  gap: Rgb;
  panelHi: string;
  panelLo: string;
  line: string;
  track: string;
  onAcc: string;
}

export type ImageLoader = (url: string) => Promise<Image | null>;

export async function renderRankSheet(
  data: RankCardData,
  style: RankCardStyle,
  load: ImageLoader,
): Promise<Buffer> {
  ensureCardFonts();
  const canvas = createCanvas(SHEET_W, SHEET_H);
  const c = canvas.getContext('2d');
  const t = buildTheme(style, data.tier?.color);

  await drawBackground(c, style, load, SHEET_W, SHEET_H);
  drawPanel(c, t, PX, PY, PW, PH, CUT, true);
  await drawAvatar(c, t, 184, 200, 100, data.avatarUrl, data.username, load);
  drawHeader(c, t, data);
  drawPennant(c, t, data);
  drawExperience(c, t, data);
  drawTiles(c, t, data);

  return canvas.toBuffer('image/png');
}

export function buildTheme(style: RankCardStyle, tierColor?: string | null): Theme {
  const bg = parseColor(style.rankBgColor, { r: 26, g: 26, b: 26 });
  // The panel is always dark glass, whatever the server's background colour:
  // a light page colour is pulled down so light text stays readable on it.
  const base = luminance(bg) > 0.3 ? mix(bg, BLACK, 0.74) : bg;
  const onPanel = (v: Rgb, minLum: number): Rgb => (luminance(v) < minLum ? mix(v, WHITE, 0.55) : v);
  const acc = onPanel(parseColor(style.rankAccentColor, { r: 139, g: 92, b: 246 }), 0.22);
  const acc2 = onPanel(parseColor(style.rankProgressColor, acc), 0.22);
  const rank = onPanel(parseColor(tierColor, acc), 0.22);
  const ink = parseColor(style.rankPrimaryTextColor, WHITE);
  const sub = parseColor(style.rankSecondaryTextColor, { r: 176, g: 176, b: 176 });
  return {
    family: fontFamily(style.rankCardFont),
    ink: css(luminance(ink) < 0.6 ? WHITE : ink),
    sub: css(luminance(sub) < 0.42 ? mix(sub, WHITE, 0.6) : sub),
    acc,
    acc2,
    rank,
    gap: mix(base, BLACK, 0.35),
    panelHi: css(mix(base, WHITE, 0.16), 0.82),
    panelLo: css(mix(base, BLACK, 0.3), 0.88),
    line: 'rgba(255,255,255,0.30)',
    track: css(mix(base, BLACK, 0.6), 0.8),
    onAcc: luminance(acc) > 0.55 ? css(mix(base, BLACK, 0.45)) : '#ffffff',
  };
}

export async function drawBackground(
  c: SKRSContext2D,
  style: RankCardStyle,
  load: ImageLoader,
  W: number,
  H: number,
): Promise<void> {
  c.fillStyle = css(parseColor(style.rankBgColor, { r: 26, g: 26, b: 26 }));
  c.fillRect(0, 0, W, H);
  if (style.rankBgImageUrl) {
    const img = await load(style.rankBgImageUrl);
    if (img) drawCover(c, img, 0, 0, W, H);
  }
  const opacity = clamp(style.rankOverlayOpacity ?? 40, 0, 100) / 100;
  if (opacity > 0 && style.rankBgImageUrl) {
    // Over artwork the overlay is a light veil — the panel already carries the contrast.
    c.fillStyle = `rgba(0,0,0,${(opacity * 0.5).toFixed(3)})`;
    c.fillRect(0, 0, W, H);
  }
  const v = c.createRadialGradient(W / 2, H * 0.45, H * 0.55, W / 2, H * 0.45, W * 0.62);
  v.addColorStop(0, 'rgba(0,0,0,0)');
  v.addColorStop(1, 'rgba(0,0,0,0.5)');
  c.fillStyle = v;
  c.fillRect(0, 0, W, H);
}

export function drawPanel(
  c: SKRSContext2D,
  t: Theme,
  PX: number,
  PY: number,
  PW: number,
  PH: number,
  CUT: number,
  deco: boolean,
): void {
  // Drop shadow + face
  c.save();
  c.shadowColor = 'rgba(0,0,0,0.5)';
  c.shadowBlur = 26;
  c.shadowOffsetY = 14;
  cutPath(c, PX, PY, PW, PH, CUT);
  const g = c.createLinearGradient(0, PY, 0, PY + PH);
  g.addColorStop(0, t.panelHi);
  g.addColorStop(1, t.panelLo);
  c.fillStyle = g;
  c.fill();
  c.restore();

  // Fine diagonal hairlines, clipped to the panel
  c.save();
  cutPath(c, PX, PY, PW, PH, CUT);
  c.clip();
  c.strokeStyle = 'rgba(255,255,255,0.035)';
  c.lineWidth = 2;
  c.beginPath();
  for (let x = PX - PH; x < PX + PW + PH; x += 13) {
    c.moveTo(x, PY + PH);
    c.lineTo(x + PH, PY);
  }
  c.stroke();
  c.restore();

  // Border
  cutPath(c, PX + 0.75, PY + 0.75, PW - 1.5, PH - 1.5, CUT);
  c.strokeStyle = t.line;
  c.lineWidth = 1.5;
  c.stroke();

  if (!deco) return;
  // Accent line + corner brackets (laid out for the 944×320 panel)
  const lg = c.createLinearGradient(84, 0, 384, 0);
  lg.addColorStop(0, css(t.acc));
  lg.addColorStop(1, css(t.acc, 0));
  c.fillStyle = lg;
  c.fillRect(84, PY + 2, 300, 3);
  c.strokeStyle = css(t.acc, 0.85);
  c.lineWidth = 3;
  c.beginPath();
  c.moveTo(940, 55.5);
  c.lineTo(968.5, 55.5);
  c.lineTo(968.5, 84);
  c.moveTo(55.5, 316);
  c.lineTo(55.5, 344.5);
  c.lineTo(84, 344.5);
  c.stroke();
}

export async function drawAvatar(
  c: SKRSContext2D,
  t: Theme,
  cx: number,
  cy: number,
  r: number,
  avatarUrl: string | null | undefined,
  username: string,
  load: ImageLoader,
  ringColor?: Rgb,
): Promise<void> {
  const k = r / 100;
  const ringC = ringColor ?? t.rank;

  // Glow + ring in the rank colour with two highlights
  c.save();
  c.shadowColor = css(ringC, 0.9);
  c.shadowBlur = 30 * k;
  const ring = c.createConicGradient(-Math.PI / 2, cx, cy);
  const rc = css(ringC);
  ring.addColorStop(0, rc);
  ring.addColorStop(0.12, '#ffffff');
  ring.addColorStop(0.25, rc);
  ring.addColorStop(0.5, rc);
  ring.addColorStop(0.62, '#ffffff');
  ring.addColorStop(0.75, rc);
  ring.addColorStop(1, rc);
  c.fillStyle = ring;
  c.beginPath();
  c.arc(cx, cy, r + Math.max(5, 14 * k), 0, Math.PI * 2);
  c.fill();
  c.restore();

  c.fillStyle = css(t.gap);
  c.beginPath();
  c.arc(cx, cy, r + Math.max(2, 5 * k), 0, Math.PI * 2);
  c.fill();

  const img = avatarUrl ? await load(avatarUrl) : null;
  c.save();
  c.beginPath();
  c.arc(cx, cy, r, 0, Math.PI * 2);
  c.closePath();
  c.clip();
  if (img) {
    drawCover(c, img, cx - r, cy - r, r * 2, r * 2);
  } else {
    const g = c.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
    g.addColorStop(0, css(mix(ringC, WHITE, 0.25)));
    g.addColorStop(1, css(mix(t.acc, BLACK, 0.15)));
    c.fillStyle = g;
    c.fillRect(cx - r, cy - r, r * 2, r * 2);
    c.fillStyle = '#ffffff';
    setFont(c, 700, Math.round(92 * k), t.family);
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(Array.from(cleanName(username, '?'))[0].toUpperCase(), cx, cy + 4 * k);
  }
  c.restore();
}

export function softShadow(c: SKRSContext2D): void {
  c.shadowColor = 'rgba(0,0,0,0.55)';
  c.shadowBlur = 6;
  c.shadowOffsetY = 2;
}

function drawHeader(c: SKRSContext2D, t: Theme, data: RankCardData): void {
  c.save();
  softShadow(c);
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';

  // Name — shrinks to fit, never runs under the level flag
  const name = fitText(c, cleanName(data.username), 470, 56, 30, 700, t.family);
  c.fillStyle = t.ink;
  c.fillText(name.text, TX - 2, 108);

  if (data.tier) {
    const y = 148;
    c.fillStyle = css(t.rank);
    diamondPath(c, TX + 10, y - 8, 10);
    c.fill();
    const tier = fitText(c, cleanName(data.tier.name, ''), 300, 24, 16, 700, t.family);
    c.fillText(tier.text, TX + 30, y);
    const tw = c.measureText(tier.text).width;
    if (data.nextTier) {
      const nx = TX + 30 + tw + 14;
      const room = 800 - nx;
      if (room > 90) {
        // small arrow
        c.strokeStyle = t.ink;
        c.globalAlpha = 0.8;
        c.lineWidth = 2.5;
        c.lineCap = 'round';
        c.lineJoin = 'round';
        c.beginPath();
        c.moveTo(nx, y - 7);
        c.lineTo(nx + 16, y - 7);
        c.moveTo(nx + 10, y - 13);
        c.lineTo(nx + 16, y - 7);
        c.lineTo(nx + 10, y - 1);
        c.stroke();
        const suffix = ` at lvl ${data.nextTier.startLevel}`;
        setFont(c, 600, 17, t.family);
        const sw = c.measureText(suffix).width;
        const nt = fitText(c, cleanName(data.nextTier.name, ''), room - 26 - sw, 17, 13, 600, t.family);
        c.fillStyle = t.ink;
        c.fillText(nt.text + suffix, nx + 26, y - 1);
        c.globalAlpha = 1;
      }
    }
  }
  c.restore();
}

function drawPennant(c: SKRSContext2D, t: Theme, data: RankCardData): void {
  const x = 832;
  const y = PY + 1;
  const w = 96;
  const h = 124;
  c.save();
  c.shadowColor = 'rgba(0,0,0,0.4)';
  c.shadowBlur = 8;
  c.shadowOffsetY = 6;
  c.beginPath();
  c.moveTo(x, y);
  c.lineTo(x + w, y);
  c.lineTo(x + w, y + h * 0.76);
  c.lineTo(x + w / 2, y + h);
  c.lineTo(x, y + h * 0.76);
  c.closePath();
  const g = c.createLinearGradient(0, y, 0, y + h);
  g.addColorStop(0, css(t.acc2));
  g.addColorStop(1, css(t.acc));
  c.fillStyle = g;
  c.fill();
  c.restore();

  c.fillStyle = t.onAcc;
  c.textBaseline = 'alphabetic';
  setFont(c, 700, 13, t.family);
  fillSpaced(c, 'LVL', x + w / 2, y + 28, 2.4, 'center');
  const lvl = String(data.level);
  setFont(c, 700, lvl.length > 2 ? 36 : 46, t.family);
  c.textAlign = 'center';
  c.fillText(lvl, x + w / 2, y + 76);
  c.textAlign = 'left';
}

function drawExperience(c: SKRSContext2D, t: Theme, data: RankCardData): void {
  const pct = clamp(data.progressPct, 0, 100);
  c.textBaseline = 'alphabetic';

  c.save();
  softShadow(c);
  c.fillStyle = t.sub;
  setFont(c, 600, 15, t.family);
  fillSpaced(c, 'EXPERIENCE', TX, 204, 3);
  c.fillStyle = css(t.acc);
  setFont(c, 700, 20, t.family);
  c.textAlign = 'right';
  c.fillText(`${fmtInt(data.currentLevelXp)} / ${fmtInt(data.neededXp)} xp`, RIGHT, 204);
  c.restore();

  // Skewed, segmented bar
  const bx = 342;
  const by = 214;
  const bw = 606;
  const bh = 24;
  const segs = 20;
  c.save();
  c.translate(bx, by + bh / 2);
  c.transform(1, 0, -0.325, 1, 0, 0);
  c.fillStyle = t.track;
  c.fillRect(0, -bh / 2, bw, bh);
  const fw = (bw * pct) / 100;
  if (fw > 0) {
    const g = c.createLinearGradient(0, 0, bw, 0);
    g.addColorStop(0, css(t.acc2));
    g.addColorStop(1, css(t.acc));
    c.fillStyle = g;
    c.fillRect(0, -bh / 2, fw, bh);
    // gloss + lower shade
    c.fillStyle = 'rgba(255,255,255,0.35)';
    c.fillRect(0, -bh / 2, fw, 2);
    c.fillStyle = 'rgba(0,0,0,0.14)';
    c.fillRect(0, bh / 2 - 6, fw, 6);
  }
  c.fillStyle = css(t.gap);
  const step = bw / segs;
  for (let i = 1; i < segs; i++) c.fillRect(i * step - 3, -bh / 2, 3, bh);
  c.strokeStyle = t.line;
  c.lineWidth = 1.5;
  c.strokeRect(0.75, -bh / 2 + 0.75, bw - 1.5, bh - 1.5);
  c.restore();

  // Under the bar
  c.save();
  softShadow(c);
  setFont(c, 600, 16, t.family);
  c.fillStyle = t.sub;
  c.textAlign = 'left';
  const left = Math.max(0, data.neededXp - data.currentLevelXp);
  c.fillText(data.level >= MAX_LEVEL ? 'max level' : `${fmtInt(left)} xp to level ${data.level + 1}`, TX, 260);
  if (data.rival) {
    const head = `${fmtInt(data.rival.xpGap)} xp to overtake `;
    const hw = c.measureText(head).width;
    const nm = fitText(c, cleanName(data.rival.name), 300 - hw - 22, 16, 12, 600, t.family);
    setFont(c, 600, 16, t.family);
    const total = hw + c.measureText(nm.text).width;
    c.fillStyle = css(t.acc);
    c.fillText(head + nm.text, RIGHT - total, 260);
    diamondPath(c, RIGHT - total - 13, 254, 6);
    c.fill();
  }
  c.restore();
}

function drawTiles(c: SKRSContext2D, t: Theme, data: RankCardData): void {
  const voice = data.voiceMinutes >= 60 ? `${fmtInt(Math.floor(data.voiceMinutes / 60))} h` : `${fmtInt(data.voiceMinutes)} min`;
  const top =
    data.rank > 0 && data.totalMembers > 0
      ? `top ${Math.max(1, Math.ceil((data.rank / data.totalMembers) * 100))}%`
      : '';
  const tiles: Array<[label: string, value: string, note: string]> = [
    ['MESSAGES', fmtInt(data.messagesCount), ''],
    ['VOICE', voice, ''],
    ['TOTAL XP', compact(data.totalXp), ''],
    ['STANDING', data.rank > 0 ? `#${fmtInt(data.rank)}` : '—', top],
  ];
  const y = 274;
  const w = 146;
  const h = 62;
  tiles.forEach(([label, value, note], i) => {
    const x = TX + i * 156;
    cutPath(c, x, y, w, h, 12);
    c.fillStyle = t.track;
    c.fill();
    c.fillStyle = css(t.acc);
    c.fillRect(x, y + 12, 4, h - 12);

    c.save();
    c.textBaseline = 'alphabetic';
    c.fillStyle = t.sub;
    setFont(c, 600, 13, t.family);
    fillSpaced(c, label, x + 18, y + 22, 2.6);
    softShadow(c);
    const hasNote = note.length > 0;
    setFont(c, 600, 15, t.family);
    const noteW = hasNote ? c.measureText(' ' + note).width + 4 : 0;
    const v = fitText(c, value, w - 30 - noteW, 26, 16, 700, t.family);
    c.fillStyle = css(t.acc);
    c.textAlign = 'left';
    c.fillText(v.text, x + 16, y + 50);
    if (hasNote) {
      const vw = c.measureText(v.text).width;
      setFont(c, 600, 15, t.family);
      c.fillStyle = t.ink;
      c.globalAlpha = 0.75;
      c.fillText(note, x + 16 + vw + 7, y + 50);
    }
    c.restore();
  });
}

/** Total XP stays readable in a 146 px tile: 7 910 → "7 910", 1 250 000 → "1.25M". */
function compact(v: bigint): string {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return '0';
  if (n < 1_000_000) return fmtInt(n);
  if (n < 1_000_000_000) return `${trim(n / 1_000_000)}M`;
  return `${trim(n / 1_000_000_000)}B`;
}

function trim(x: number): string {
  return (x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2)).replace(/\.?0+$/, '');
}
