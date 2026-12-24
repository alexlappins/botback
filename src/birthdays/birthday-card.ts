import type { SKRSContext2D } from '@napi-rs/canvas';
import { type Rgb, cleanName, css, fillSpaced, fitText, setFont } from '../cards/card-kit';
import type { RankCardStyle } from '../leveling/rank-card-renderer.service';
import { type Theme, drawAvatar, drawBackground, drawPanel, softShadow } from '../leveling/rank-sheet-renderer';
import { setup, tile } from '../youtube/youtube-cards';

const W = 1024;
const H = 440;
const GOLD: Rgb = { r: 255, g: 214, b: 110 };

export interface BirthdayCardData {
  name: string;
  avatarUrl: string | null;
  /** "24 December" */
  date: string;
  /** "March 2026" */
  memberSince: string;
  level: number | null;
  rankName: string | null;
}

/** Small repeatable random: the same person always gets the same confetti. */
function rng(seed: string) {
  let a = 2166136261;
  for (const ch of seed) a = Math.imul(a ^ ch.charCodeAt(0), 16777619);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function confetti(c: SKRSContext2D, t: Theme, seed: string): void {
  const r = rng(seed);
  const cols = [GOLD, t.acc, t.acc2, { r: 255, g: 255, b: 255 }];
  for (let i = 0; i < 90; i++) {
    const x = 50 + r() * (W - 100);
    const y = 46 + r() * (H - 100);
    // Thinner where the text is
    const inText = x > 300 && y > 100 && y < 372;
    if (inText && r() < 0.86) continue;
    c.save();
    c.translate(x, y);
    c.rotate(r() * Math.PI);
    c.fillStyle = css(cols[Math.floor(r() * cols.length)], inText ? 0.25 : 0.55 + r() * 0.4);
    const s = 5 + r() * 8;
    if (r() < 0.3) {
      c.beginPath();
      c.arc(0, 0, s / 2.4, 0, Math.PI * 2);
      c.fill();
    } else c.fillRect(-s / 2, -s / 5, s, s / 2.5);
    c.restore();
  }
}

/** "Happy birthday" card, 1024×440. The year is never asked, so the age is never shown. */
export async function renderBirthdayCard(d: BirthdayCardData, style: RankCardStyle): Promise<Buffer> {
  const { canvas, c, t, load } = setup(H, style);
  await drawBackground(c, style, load, W, H);
  drawPanel(c, t, 40, 36, W - 80, H - 72, 30, false);
  confetti(c, t, d.name + d.date);
  await drawAvatar(c, t, 186, 220, 84, d.avatarUrl, d.name, load, GOLD);

  c.save();
  softShadow(c);
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  c.fillStyle = css(GOLD);
  setFont(c, 700, 22, t.family);
  fillSpaced(c, 'HAPPY BIRTHDAY', 318, 142, 6, 'left');
  c.fillStyle = t.ink;
  const name = fitText(c, cleanName(d.name), W - 84 - 318, 68, 30, 700, t.family);
  c.fillText(name.text, 316, 214);
  c.restore();

  const items: [string, string][] = [
    ['TODAY', d.date],
    ['WITH US SINCE', d.memberSince],
  ];
  if (d.level !== null) items.push(['LEVEL', d.rankName ? `${d.level} · ${d.rankName}` : String(d.level)]);
  const gap = 12;
  const w = (W - 84 - 318 - gap * (items.length - 1)) / items.length;
  items.forEach(([a, b], i) => tile(c, t, 318 + i * (w + gap), 262, w, a, cleanName(b, '—'), i === 0));
  return canvas.toBuffer('image/png');
}
