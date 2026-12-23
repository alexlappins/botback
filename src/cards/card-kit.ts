import { GlobalFonts, loadImage, type Canvas, type Image, type SKRSContext2D } from '@napi-rs/canvas';
import { existsSync } from 'fs';
import { join } from 'path';

/**
 * Shared drawing kit for the bot's image cards (rank sheet first; welcome
 * ticket, level-up, leaderboard and live cards build on the same pieces).
 * Pure canvas code — no Nest, no discord.js — so it can be rendered and
 * measured from a plain node script.
 */

export type CardFont = 'inter' | 'fredoka';

// One family per subset file: Skia falls back per character across the
// families listed in ctx.font, but not across files registered under one name.
const FONT_FILES: Array<[file: string, family: string]> = [];
for (const w of [600, 700]) {
  FONT_FILES.push(
    [`inter-${w}.woff2`, 'LvlInter'],
    [`inter-latin-ext-${w}.woff2`, 'LvlInterExt'],
    [`inter-cyrillic-${w}.woff2`, 'LvlInterCyr'],
    [`inter-cyrillic-ext-${w}.woff2`, 'LvlInterCyrExt'],
    [`inter-greek-${w}.woff2`, 'LvlInterGreek'],
    [`fredoka-${w}.woff2`, 'LvlFredoka'],
    [`fredoka-latin-ext-${w}.woff2`, 'LvlFredokaExt'],
  );
}
const INTER_CHAIN =
  'LvlInter, LvlInterExt, LvlInterCyr, LvlInterCyrExt, LvlInterGreek, "Noto Color Emoji", "Noto Sans CJK JP", "Noto Sans CJK SC", Sans';
let fontsReady = false;

/** Register bundled fonts once. Missing files only log — cards fall back to Sans. */
export function ensureCardFonts(): void {
  if (fontsReady) return;
  fontsReady = true;
  const dirs = [join(__dirname, '..', 'assets', 'fonts'), join(process.cwd(), 'src', 'assets', 'fonts')];
  const dir = dirs.find((d) => existsSync(d));
  if (!dir) return;
  for (const [file, family] of FONT_FILES) {
    const p = join(dir, file);
    if (existsSync(p)) GlobalFonts.registerFromPath(p, family);
  }
}

export function fontFamily(font: CardFont | string | null | undefined): string {
  return font === 'fredoka' ? `LvlFredoka, LvlFredokaExt, ${INTER_CHAIN}` : INTER_CHAIN;
}

// ── Colours ────────────────────────────────────────────────

export interface Rgb { r: number; g: number; b: number }

/** Parse #RGB / #RRGGBB / rgb()/rgba(); anything else → fallback. Never throws. */
export function parseColor(v: string | null | undefined, fallback: Rgb): Rgb {
  if (!v) return fallback;
  const s = v.trim();
  let m = /^#([0-9a-f]{3})$/i.exec(s);
  if (m) {
    const h = m[1];
    return { r: parseInt(h[0] + h[0], 16), g: parseInt(h[1] + h[1], 16), b: parseInt(h[2] + h[2], 16) };
  }
  m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(s);
  if (m) {
    const h = m[1];
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
  }
  m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i.exec(s);
  if (m) return { r: clamp(+m[1], 0, 255), g: clamp(+m[2], 0, 255), b: clamp(+m[3], 0, 255) };
  return fallback;
}

export function mix(a: Rgb, b: Rgb, t: number): Rgb {
  return { r: a.r + (b.r - a.r) * t, g: a.g + (b.g - a.g) * t, b: a.b + (b.b - a.b) * t };
}

export function css(c: Rgb, alpha = 1): string {
  return `rgba(${Math.round(c.r)},${Math.round(c.g)},${Math.round(c.b)},${alpha})`;
}

export function luminance(c: Rgb): number {
  return (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;
}

export const WHITE: Rgb = { r: 255, g: 255, b: 255 };
export const BLACK: Rgb = { r: 0, g: 0, b: 0 };

export function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

/** 12450 → "12 450" (space groups, as on the approved cards). */
export function fmtInt(v: number | bigint): string {
  const n = typeof v === 'bigint' ? v : BigInt(Math.trunc(Number.isFinite(v) ? v : 0));
  const neg = n < 0n;
  const digits = (neg ? -n : n).toString();
  return (neg ? '-' : '') + digits.replace(/\B(?=(\d{3})+$)/g, ' ');
}

// ── Images ─────────────────────────────────────────────────

/** Draw an image so it covers the w×h box (centre-crop, aspect kept). */
export function drawCover(c: SKRSContext2D, img: Image | Canvas, x: number, y: number, w: number, h: number): void {
  const target = w / h;
  const src = img.width / img.height;
  let sx = 0;
  let sy = 0;
  let cw = img.width;
  let ch = img.height;
  if (src > target) {
    cw = img.height * target;
    sx = (img.width - cw) / 2;
  } else {
    ch = img.width / target;
    sy = (img.height - ch) / 2;
  }
  c.drawImage(img, sx, sy, cw, ch, x, y, w, h);
}

/**
 * Card backdrop: colour, artwork (cover-cropped), a light veil over artwork and a soft vignette.
 * Shared by the still cards and by the animated-background worker, so both look the same.
 */
export function paintCardBackdrop(
  c: SKRSContext2D,
  img: Image | Canvas | null,
  bgColor: string | null | undefined,
  overlayOpacity: number | null | undefined,
  W: number,
  H: number,
  /** The veil goes on whenever artwork is set, even if it failed to load (unchanged behaviour). */
  hasArtwork: boolean = !!img,
): void {
  c.fillStyle = css(parseColor(bgColor, { r: 26, g: 26, b: 26 }));
  c.fillRect(0, 0, W, H);
  if (img) drawCover(c, img, 0, 0, W, H);
  if (hasArtwork) {
    const opacity = clamp(overlayOpacity ?? 40, 0, 100) / 100;
    if (opacity > 0) {
      // Over artwork the overlay is a light veil — the panel already carries the contrast.
      c.fillStyle = `rgba(0,0,0,${(opacity * 0.5).toFixed(3)})`;
      c.fillRect(0, 0, W, H);
    }
  }
  const v = c.createRadialGradient(W / 2, H * 0.45, H * 0.55, W / 2, H * 0.45, W * 0.62);
  v.addColorStop(0, 'rgba(0,0,0,0)');
  v.addColorStop(1, 'rgba(0,0,0,0.5)');
  c.fillStyle = v;
  c.fillRect(0, 0, W, H);
}

// ── Shapes ─────────────────────────────────────────────────

/** Rectangle with the top-left and bottom-right corners cut off. */
export function cutPath(c: SKRSContext2D, x: number, y: number, w: number, h: number, cut: number): void {
  const k = Math.min(cut, w / 2, h / 2);
  c.beginPath();
  c.moveTo(x + k, y);
  c.lineTo(x + w, y);
  c.lineTo(x + w, y + h - k);
  c.lineTo(x + w - k, y + h);
  c.lineTo(x, y + h);
  c.lineTo(x, y + k);
  c.closePath();
}

export function roundRectPath(c: SKRSContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const k = Math.min(r, w / 2, h / 2);
  c.beginPath();
  c.moveTo(x + k, y);
  c.arcTo(x + w, y, x + w, y + h, k);
  c.arcTo(x + w, y + h, x, y + h, k);
  c.arcTo(x, y + h, x, y, k);
  c.arcTo(x, y, x + w, y, k);
  c.closePath();
}

export function diamondPath(c: SKRSContext2D, cx: number, cy: number, r: number): void {
  c.beginPath();
  c.moveTo(cx, cy - r);
  c.lineTo(cx + r, cy);
  c.lineTo(cx, cy + r);
  c.lineTo(cx - r, cy);
  c.closePath();
}

// ── Text ───────────────────────────────────────────────────

export function setFont(c: SKRSContext2D, weight: 600 | 700, px: number, family: string): void {
  c.font = `${weight} ${px}px ${family}`;
}

/** Width of text drawn with manual letter spacing. */
export function spacedWidth(c: SKRSContext2D, text: string, spacing: number): number {
  let w = 0;
  for (const ch of text) w += c.measureText(ch).width + spacing;
  return Math.max(0, w - spacing);
}

/** Draw text with manual letter spacing (canvas letterSpacing is not reliable across versions). */
export function fillSpaced(
  c: SKRSContext2D,
  text: string,
  x: number,
  y: number,
  spacing: number,
  align: 'left' | 'center' | 'right' = 'left',
): void {
  const total = spacedWidth(c, text, spacing);
  let cx = align === 'left' ? x : align === 'center' ? x - total / 2 : x - total;
  const prev = c.textAlign;
  c.textAlign = 'left';
  for (const ch of text) {
    c.fillText(ch, cx, y);
    cx += c.measureText(ch).width + spacing;
  }
  c.textAlign = prev;
}

/**
 * Pick the largest font size ≤ maxPx at which `text` fits `maxWidth`; below
 * minPx the text is truncated with an ellipsis instead. Leaves ctx.font set.
 */
export function fitText(
  c: SKRSContext2D,
  text: string,
  maxWidth: number,
  maxPx: number,
  minPx: number,
  weight: 600 | 700,
  family: string,
): { text: string; px: number } {
  let px = maxPx;
  setFont(c, weight, px, family);
  while (px > minPx && c.measureText(text).width > maxWidth) {
    px -= 2;
    setFont(c, weight, px, family);
  }
  if (c.measureText(text).width <= maxWidth) return { text, px };
  const chars = Array.from(text);
  while (chars.length > 1 && c.measureText(chars.join('') + '…').width > maxWidth) chars.pop();
  return { text: chars.join('') + '…', px };
}

let emojiFont: boolean | null = null;

/** True when the host has a colour-emoji font; without one emoji would render as empty boxes. */
function hasEmojiFont(): boolean {
  if (emojiFont === null) {
    emojiFont = GlobalFonts.families.some((f) => /emoji/i.test(f.family));
  }
  return emojiFont;
}

const PICTO = /\p{Extended_Pictographic}/u;

/**
 * Make a display name safe to draw: drops control and zero-width characters,
 * and — only on hosts without an emoji font — emoji, so they never show up as
 * empty boxes.
 */
export function cleanName(s: string | null | undefined, fallback = 'member'): string {
  const keepEmoji = hasEmojiFont();
  let out = '';
  for (const ch of s ?? '') {
    const cp = ch.codePointAt(0) ?? 0;
    const control = cp < 0x20 || cp === 0x7f || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x2028 && cp <= 0x202f) || cp === 0xfeff;
    const emojiPart = cp === 0xfe0f || (cp >= 0x1f3fb && cp <= 0x1f3ff) || (cp >= 0x1f1e6 && cp <= 0x1f1ff) || PICTO.test(ch);
    if (control || (!keepEmoji && emojiPart)) continue;
    out += ch;
  }
  return out.replace(/\s+/g, ' ').trim() || fallback;
}

// ── Remote images ──────────────────────────────────────────

/** Download and decode an image; null on any failure or after `timeoutMs`. */
export async function fetchImage(url: string | null | undefined, timeoutMs = 6000): Promise<Image | null> {
  if (!url) return null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length || buf.length > 12 * 1024 * 1024) return null;
      return await loadImage(buf);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

/** Break text into at most `maxLines` lines of `maxWidth`; the last one gets an ellipsis. Uses ctx.font. */
export function wrapText(c: SKRSContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const words = text.split(' ').filter(Boolean);
  const lines: string[] = [];
  let line = '';
  const fits = (s: string) => c.measureText(s).width <= maxWidth;
  const hardCut = (s: string, suffix: string): string => {
    const chars = Array.from(s);
    while (chars.length > 1 && !fits(chars.join('') + suffix)) chars.pop();
    return chars.join('') + suffix;
  };
  for (let i = 0; i < words.length; i++) {
    const next = line ? `${line} ${words[i]}` : words[i];
    if (fits(next)) {
      line = next;
      continue;
    }
    if (lines.length === maxLines - 1) {
      lines.push(hardCut(next, '…'));
      return lines;
    }
    if (line) {
      lines.push(line);
      line = words[i];
      if (!fits(line)) line = hardCut(line, '…');
    } else {
      lines.push(hardCut(words[i], '…'));
      line = '';
    }
  }
  if (line) lines.push(line);
  return lines;
}
