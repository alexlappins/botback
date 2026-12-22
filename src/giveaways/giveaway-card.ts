import { createCanvas, type Image } from '@napi-rs/canvas';

import { type Rgb, css, cleanName, ensureCardFonts, fetchImage, fillSpaced, fitText, fmtInt, setFont } from '../cards/card-kit';
import type { RankCardStyle } from '../leveling/rank-card-renderer.service';
import { type Theme, buildTheme, drawAvatar, drawBackground, drawPanel, softShadow } from '../leveling/rank-sheet-renderer';

const GOLD: Rgb = { r: 255, g: 214, b: 110 };

export interface WinnerCardData {
  prize: string;
  winners: { name: string; avatar: string | null }[];
  entrants: number;
  host: string;
}

/** "Giveaway winners" card, 1024×480, same look as /rank and goal cards (gold accent). */
export async function renderWinnerCard(d: WinnerCardData, style: RankCardStyle): Promise<Buffer> {
  ensureCardFonts();
  const W = 1024;
  const H = 480;
  const canvas = createCanvas(W, H);
  const c = canvas.getContext('2d');
  const base = buildTheme(style, null);
  const t: Theme = { ...base, acc: GOLD, acc2: { r: 255, g: 241, b: 184 }, sub: '#FFE9A8', onAcc: '#3a2a06' };
  const cache = new Map<string, Promise<Image | null>>();
  const load = (u: string) => {
    let p = cache.get(u);
    if (!p) {
      p = fetchImage(u);
      cache.set(u, p);
    }
    return p;
  };
  await drawBackground(c, style, load, W, H);
  drawPanel(c, t, 40, 40, W - 80, H - 80, 30, true);

  c.save();
  softShadow(c);
  c.textBaseline = 'alphabetic';
  c.fillStyle = css(GOLD);
  setFont(c, 700, 15, t.family);
  fillSpaced(c, 'GIVEAWAY WINNERS', 84, 92, 3, 'left');
  const title = fitText(c, cleanName(d.prize, 'Giveaway'), W - 170, 46, 22, 700, t.family);
  c.textAlign = 'left';
  c.fillStyle = t.ink;
  c.fillText(title.text, 82, 148);
  c.restore();

  const shown = d.winners.slice(0, 5);
  const more = d.winners.length - shown.length;
  const slot = (W - 168) / Math.max(1, shown.length);
  const r = shown.length <= 2 ? 52 : shown.length === 3 ? 48 : 42;
  for (let i = 0; i < shown.length; i += 1) {
    const cx = 84 + slot * i + slot / 2;
    await drawAvatar(c, t, cx, 262, r, shown[i].avatar, shown[i].name, load, GOLD);
    c.save();
    softShadow(c);
    c.textAlign = 'center';
    c.fillStyle = t.ink;
    const name = fitText(c, cleanName(shown[i].name, 'winner'), slot - 16, 24, 14, 700, t.family);
    c.fillText(name.text, cx, 262 + r + 38);
    c.restore();
  }

  c.save();
  softShadow(c);
  c.textAlign = 'left';
  c.fillStyle = t.sub;
  setFont(c, 600, 18, t.family);
  const foot = `${fmtInt(d.entrants)} ${d.entrants === 1 ? 'entrant' : 'entrants'} · hosted by ${cleanName(d.host, 'the team')}${more > 0 ? ` · +${more} more winner${more > 1 ? 's' : ''}` : ''}`;
  c.fillText(fitText(c, foot, W - 170, 18, 12, 600, t.family).text, 84, H - 76);
  c.restore();
  return canvas.toBuffer('image/png');
}
