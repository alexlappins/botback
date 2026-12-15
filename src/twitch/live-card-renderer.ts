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
  fmtInt,
  roundRectPath,
  setFont,
  wrapText,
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
 * "Stream is live" card, 1024×400 — the approved T2 design
 * (project doc claude/live-card-spec.md): streamer and text on the left,
 * stream preview on the right. Uses the server's rank-card colours.
 */

export interface LiveCardData {
  streamer: string;
  login: string;
  avatarUrl: string | null;
  title: string;
  game: string;
  viewers: number;
  /** Twitch preview with {width}/{height} already substituted, or null. */
  previewUrl: string | null;
}

/** Colours used when a server has never touched its rank-card settings. */
export const DEFAULT_CARD_STYLE: RankCardStyle = {
  rankBgImageUrl: null,
  rankBgColor: '#1a1a1a',
  rankOverlayOpacity: 40,
  rankPrimaryTextColor: '#FFFFFF',
  rankSecondaryTextColor: '#B0B0B0',
  rankAccentColor: '#8b5cf6',
  rankProgressColor: '#8b5cf6',
  rankProgressBgColor: 'rgba(255,255,255,0.2)',
  rankCardFont: 'inter',
} as RankCardStyle;

const W = 1024;
const H = 400;
const LIVE: Rgb = { r: 255, g: 77, b: 109 };

export async function renderLiveCard(data: LiveCardData, style: RankCardStyle): Promise<Buffer> {
  ensureCardFonts();
  const canvas = createCanvas(W, H);
  const c = canvas.getContext('2d');
  const t = buildTheme(style, null);
  const cache = new Map<string, Promise<Image | null>>();
  const load = (url: string): Promise<Image | null> => {
    let p = cache.get(url);
    if (!p) {
      p = fetchImage(url);
      cache.set(url, p);
    }
    return p;
  };
  // Start both downloads together.
  const previewP = data.previewUrl ? load(data.previewUrl) : Promise.resolve(null);
  if (data.avatarUrl) void load(data.avatarUrl);

  await drawBackground(c, style, load, W, H);
  drawPanel(c, t, 40, 40, 944, 320, 30, false);

  // Streamer avatar in the red "on air" ring
  await drawAvatar(c, t, 128, 120, 48, data.avatarUrl, data.streamer, load, LIVE);

  // LIVE badge
  c.save();
  c.shadowColor = css(LIVE, 0.6);
  c.shadowBlur = 14;
  cutPath(c, 198, 70, 74, 26, 7);
  c.fillStyle = css(LIVE);
  c.fill();
  c.restore();
  c.fillStyle = '#ffffff';
  c.beginPath();
  c.arc(213, 83, 4.5, 0, Math.PI * 2);
  c.fill();
  c.textBaseline = 'middle';
  setFont(c, 700, 14, t.family);
  fillSpaced(c, 'LIVE', 224, 84, 2, 'left');

  // Name
  c.save();
  softShadow(c);
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  const name = fitText(c, cleanName(data.streamer, 'Streamer'), 250, 40, 20, 700, t.family);
  c.fillStyle = t.ink;
  c.fillText(name.text, 197, 144);

  // Stream title — up to two lines
  setFont(c, 600, 22, t.family);
  const title = cleanName(data.title, '') || `${cleanName(data.streamer, 'Streamer')} is live on Twitch`;
  const lines = wrapText(c, title, 370, 2);
  c.fillStyle = t.ink;
  lines.forEach((ln, i) => c.fillText(ln, 76, (lines.length === 1 ? 228 : 212) + i * 30));
  c.restore();

  // Tiles
  const game = cleanName(data.game, '');
  drawTile(c, t, 76, 274, 'PLAYING', game || '—');
  drawTile(c, t, 268, 274, 'VIEWERS', data.viewers > 0 ? fmtInt(data.viewers) : 'Just started');

  // Preview
  await drawPreview(c, t, data, await previewP);

  return canvas.toBuffer('image/png');
}

function drawTile(c: SKRSContext2D, t: Theme, x: number, y: number, label: string, value: string): void {
  c.save();
  cutPath(c, x, y, 178, 62, 10);
  c.fillStyle = 'rgba(255,255,255,0.07)';
  c.fill();
  c.strokeStyle = 'rgba(255,255,255,0.16)';
  c.lineWidth = 1;
  c.stroke();
  c.textBaseline = 'alphabetic';
  c.fillStyle = t.sub;
  setFont(c, 700, 11, t.family);
  fillSpaced(c, label, x + 14, y + 23, 2, 'left');
  const v = fitText(c, value, 178 - 28, 20, 13, 700, t.family);
  c.fillStyle = t.ink;
  c.textAlign = 'left';
  c.fillText(v.text, x + 14, y + 48);
  c.restore();
}

async function drawPreview(c: SKRSContext2D, t: Theme, data: LiveCardData, img: Image | null): Promise<void> {
  const x = 470;
  const y = 66;
  const w = 482;
  const h = 271;
  c.save();
  c.shadowColor = 'rgba(0,0,0,0.55)';
  c.shadowBlur = 22;
  c.shadowOffsetY = 10;
  roundRectPath(c, x, y, w, h, 12);
  c.fillStyle = '#0b0b12';
  c.fill();
  c.restore();

  c.save();
  roundRectPath(c, x, y, w, h, 12);
  c.clip();
  if (img) {
    drawCover(c, img, x, y, w, h);
    const g = c.createLinearGradient(0, y + h - 70, 0, y + h);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, 'rgba(0,0,0,0.45)');
    c.fillStyle = g;
    c.fillRect(x, y + h - 70, w, 70);
  } else {
    // No preview from Twitch yet (normal in the first minute of a stream).
    const g = c.createLinearGradient(x, y, x + w, y + h);
    g.addColorStop(0, css(t.acc2, 0.5));
    g.addColorStop(1, css(t.acc, 0.22));
    c.fillStyle = '#14121f';
    c.fillRect(x, y, w, h);
    c.fillStyle = g;
    c.fillRect(x, y, w, h);
    const glow = c.createRadialGradient(x + w / 2, y + h / 2 - 14, 10, x + w / 2, y + h / 2 - 14, 170);
    glow.addColorStop(0, css(LIVE, 0.4));
    glow.addColorStop(1, css(LIVE, 0));
    c.fillStyle = glow;
    c.fillRect(x, y, w, h);
    // play button
    const cx = x + w / 2;
    const cy = y + h / 2 - 16;
    c.beginPath();
    c.arc(cx, cy, 44, 0, Math.PI * 2);
    c.fillStyle = 'rgba(255,255,255,0.14)';
    c.fill();
    c.strokeStyle = 'rgba(255,255,255,0.75)';
    c.lineWidth = 3;
    c.stroke();
    c.beginPath();
    c.moveTo(cx - 13, cy - 20);
    c.lineTo(cx + 22, cy);
    c.lineTo(cx - 13, cy + 20);
    c.closePath();
    c.fillStyle = '#ffffff';
    c.fill();
    c.textAlign = 'center';
    c.textBaseline = 'alphabetic';
    c.fillStyle = '#ffffff';
    setFont(c, 700, 16, t.family);
    fillSpaced(c, 'STREAM STARTING', cx, y + h - 62, 3, 'center');
    c.globalAlpha = 0.8;
    const url = fitText(c, `twitch.tv/${data.login}`, w - 60, 16, 12, 600, t.family);
    c.fillText(url.text, cx, y + h - 36);
  }
  c.restore();

  roundRectPath(c, x + 0.75, y + 0.75, w - 1.5, h - 1.5, 12);
  c.strokeStyle = 'rgba(255,255,255,0.34)';
  c.lineWidth = 1.5;
  c.stroke();
}
