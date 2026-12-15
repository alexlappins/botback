import { createCanvas, type SKRSContext2D } from '@napi-rs/canvas';

import {
  cleanName,
  css,
  cutPath,
  diamondPath,
  ensureCardFonts,
  fillSpaced,
  fitText,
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
 * Level-up announcement cards, 1024×400 — the approved designs
 * (project doc claude/levelup-card-spec.md):
 *  - M1 "rank up": old tier chip → new tier chip
 *  - M4 "level up": name + current tier on the left, huge level number on the right
 * Same visual language and the same per-server colours as the /rank card.
 */

export interface LevelupCardData {
  username: string;
  avatarUrl: string | null;
  newLevel: number;
  /** Tier the member is in after the level-up (null when the server has no tiers). */
  newTier: { name: string; color: string | null } | null;
  /** Tier before the level-up; only used when `tierChanged`. */
  oldTier: { name: string; color: string | null } | null;
  tierChanged: boolean;
}

const W = 1024;
const H = 400;
const PX = 40;
const PY = 70;
const PW = 944;
const PH = 260;
const CUT = 28;
const TX = 300;

export async function renderLevelupCard(
  data: LevelupCardData,
  style: RankCardStyle,
  load: ImageLoader,
): Promise<Buffer> {
  ensureCardFonts();
  const canvas = createCanvas(W, H);
  const c = canvas.getContext('2d');
  const t = buildTheme(style, data.newTier?.color);

  await drawBackground(c, style, load, W, H);
  drawPanel(c, t, PX, PY, PW, PH, CUT, false);
  await drawAvatar(c, t, 168, 200, 84, data.avatarUrl, data.username, load);

  if (data.tierChanged && data.newTier) drawRankUp(c, t, data, style);
  else drawLevelUp(c, t, data);

  return canvas.toBuffer('image/png');
}

function label(c: SKRSContext2D, t: Theme, text: string, x: number, y: number): void {
  c.fillStyle = css(t.acc);
  setFont(c, 700, 17, t.family);
  fillSpaced(c, text, x, y, 3, 'left');
}

// ── M1: rank up ─────────────────────────────────────────────

function drawRankUp(c: SKRSContext2D, t: Theme, data: LevelupCardData, style: RankCardStyle): void {
  c.save();
  softShadow(c);
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  label(c, t, `RANK UP  ·  LEVEL ${data.newLevel}`, TX, 120);
  const name = fitText(c, cleanName(data.username), 620, 54, 28, 700, t.family);
  c.fillStyle = t.ink;
  c.fillText(name.text, TX - 2, 176);
  c.restore();

  const newName = cleanName(data.newTier!.name, 'New rank');
  const oldName = data.oldTier ? cleanName(data.oldTier.name, '') : '';

  if (!oldName) {
    // First rank ever — nothing to transition from.
    drawNewChip(c, t, TX, 202, 420, 70, newName);
    return;
  }

  // Old tier — dim chip
  const old = buildTheme(style, data.oldTier!.color).rank;
  c.save();
  cutPath(c, TX, 212, 236, 50, 12);
  c.fillStyle = 'rgba(255,255,255,0.07)';
  c.fill();
  c.strokeStyle = 'rgba(255,255,255,0.22)';
  c.lineWidth = 1.5;
  c.stroke();
  c.globalAlpha = 0.72;
  c.fillStyle = css(old);
  diamondPath(c, TX + 26, 237, 8);
  c.fill();
  const ot = fitText(c, oldName, 236 - 44 - 16, 20, 13, 600, t.family);
  c.fillStyle = t.sub;
  c.textBaseline = 'middle';
  c.fillText(ot.text, TX + 44, 238);
  c.restore();

  // Arrow
  c.save();
  c.strokeStyle = css(t.acc);
  c.lineWidth = 4;
  c.lineCap = 'round';
  c.lineJoin = 'round';
  c.beginPath();
  c.moveTo(552, 237);
  c.lineTo(582, 237);
  c.moveTo(571, 226);
  c.lineTo(582, 237);
  c.lineTo(571, 248);
  c.stroke();
  c.restore();

  drawNewChip(c, t, 598, 202, 354, 70, newName);
}

function drawNewChip(
  c: SKRSContext2D,
  t: Theme,
  x: number,
  y: number,
  w: number,
  h: number,
  name: string,
): void {
  c.save();
  c.shadowColor = css(t.acc, 0.55);
  c.shadowBlur = 22;
  cutPath(c, x, y, w, h, 16);
  const g = c.createLinearGradient(x, 0, x + w, 0);
  g.addColorStop(0, css(t.acc2));
  g.addColorStop(1, css(t.acc));
  c.fillStyle = g;
  c.fill();
  c.restore();

  c.save();
  cutPath(c, x, y, w, h, 16);
  c.clip();
  const hl = c.createLinearGradient(0, y, 0, y + h);
  hl.addColorStop(0, 'rgba(255,255,255,0.28)');
  hl.addColorStop(0.5, 'rgba(255,255,255,0)');
  c.fillStyle = hl;
  c.fillRect(x, y, w, h);
  c.restore();

  c.save();
  c.fillStyle = t.onAcc;
  diamondPath(c, x + 34, y + h / 2, 11);
  c.fill();
  const nt = fitText(c, name, w - 58 - 22, 30, 16, 700, t.family);
  c.textBaseline = 'middle';
  c.textAlign = 'left';
  c.fillText(nt.text, x + 58, y + h / 2 + 1);
  c.restore();
}

// ── M4: level up ────────────────────────────────────────────

function drawLevelUp(c: SKRSContext2D, t: Theme, data: LevelupCardData): void {
  c.save();
  softShadow(c);
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  label(c, t, 'LEVEL UP', TX, 138);
  const name = fitText(c, cleanName(data.username), 350, 56, 26, 700, t.family);
  c.fillStyle = t.ink;
  c.fillText(name.text, TX - 2, 196);

  if (data.newTier) {
    const y = 244;
    c.fillStyle = css(t.rank);
    diamondPath(c, TX + 10, y - 8, 10);
    c.fill();
    const tier = fitText(c, cleanName(data.newTier.name, ''), 320, 24, 15, 700, t.family);
    c.fillText(tier.text, TX + 30, y);
  }
  c.restore();

  // Divider
  const dg = c.createLinearGradient(0, PY + 34, 0, PY + PH - 34);
  dg.addColorStop(0, 'rgba(255,255,255,0)');
  dg.addColorStop(0.5, 'rgba(255,255,255,0.34)');
  dg.addColorStop(1, 'rgba(255,255,255,0)');
  c.fillStyle = dg;
  c.fillRect(667, PY + 34, 2, PH - 68);

  // Big level number
  const cx = 826;
  c.save();
  c.textAlign = 'center';
  c.textBaseline = 'alphabetic';
  c.fillStyle = t.sub;
  setFont(c, 700, 17, t.family);
  fillSpaced(c, 'LEVEL', cx, 126, 5, 'center');

  const lvl = String(data.newLevel);
  let px = 150;
  setFont(c, 700, px, t.family);
  while (px > 60 && c.measureText(lvl).width > 244) {
    px -= 6;
    setFont(c, 700, px, t.family);
  }
  const by = 200 + px * 0.36 + 22;
  const g = c.createLinearGradient(0, by - px * 0.74, 0, by);
  g.addColorStop(0, css(t.acc2));
  g.addColorStop(1, css(t.acc));
  c.shadowColor = css(t.acc, 0.5);
  c.shadowBlur = 26;
  c.fillStyle = g;
  c.fillText(lvl, cx, by);
  c.restore();
}
