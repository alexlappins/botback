import { type Rgb, cleanName, css, cutPath, fillSpaced, fitText, fmtInt, setFont, wrapText } from '../cards/card-kit';
import type { RankCardStyle } from '../leveling/rank-card-renderer.service';
import { type ImageLoader, drawAvatar, drawBackground, drawPanel, softShadow } from '../leveling/rank-sheet-renderer';
import { badge, setup } from '../youtube/youtube-cards';

const W = 1024;
const L = 84;
const R = W - 84;
const GOLD: Rgb = { r: 255, g: 214, b: 110 };

export interface PollCardData {
  question: string;
  options: { label: string; votes: number; faces?: { name: string; avatar: string | null }[] }[];
  /** People, not votes: with several answers allowed the two differ. */
  voters: number;
  /** Ready text: "ends in 2 h", "24 Dec, 18:00 UTC", … */
  footer: string;
  closed: boolean;
  /** Results stay hidden until the end. */
  secret?: boolean;
}

/** Whole percents that add up to 100 (largest remainder). */
export function percents(votes: number[]): number[] {
  const total = votes.reduce((a, b) => a + b, 0);
  if (!total) return votes.map(() => 0);
  const raw = votes.map((v) => (v / total) * 100);
  const out = raw.map(Math.floor);
  let left = 100 - out.reduce((a, b) => a + b, 0);
  for (const { i } of raw.map((v, i) => ({ i, f: v - Math.floor(v) })).sort((a, b) => b.f - a.f)) {
    if (left-- <= 0) break;
    out[i]++;
  }
  return out;
}

/** Poll card, 1024 wide, as tall as its answers need. The winner turns gold when the poll is over. */
export async function renderPollCard(d: PollCardData, style: RankCardStyle, loadAvatar?: ImageLoader): Promise<Buffer> {
  const opts = d.options.slice(0, 10);
  const row = opts.length > 6 ? 58 : 70;
  const probe = setup(10, style);
  setFont(probe.c, 700, 38, probe.t.family);
  const title = wrapText(probe.c, cleanName(d.question, 'Poll'), R - L, 2);
  const top = 132 + title.length * 46;
  const H = top + opts.length * row + 86;
  const { canvas, c, t, load } = setup(H, style);
  await drawBackground(c, style, load, W, H);
  drawPanel(c, t, 40, 36, W - 80, H - 72, 30, false);

  const w = badge(c, t, L, 64, d.closed ? 'POLL RESULTS' : 'POLL', d.closed ? GOLD : t.acc, !d.closed, d.closed ? '#3a2a06' : t.onAcc);
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  c.fillStyle = t.sub;
  setFont(c, 600, 17, t.family);
  c.fillText(`${fmtInt(d.voters)} ${d.voters === 1 ? 'person' : 'people'} voted`, L + w + 16, 85);

  c.save();
  softShadow(c);
  c.fillStyle = t.ink;
  setFont(c, 700, 38, t.family);
  title.forEach((ln, i) => c.fillText(ln, L, 142 + i * 46));
  c.restore();

  const pct = percents(opts.map((o) => o.votes));
  const best = Math.max(...opts.map((o) => o.votes));
  const barH = row - 14;
  for (let i = 0; i < opts.length; i++) {
    const o = opts[i];
    const y = top + i * row;
    const lead = !d.secret && best > 0 && o.votes === best;
    const col = lead && d.closed ? GOLD : lead ? t.acc : t.acc2;
    // Track
    cutPath(c, L, y, R - L, barH, 12);
    c.fillStyle = 'rgba(255,255,255,0.07)';
    c.fill();
    // Fill
    if (!d.secret && o.votes > 0) {
      c.save();
      cutPath(c, L, y, R - L, barH, 12);
      c.clip();
      const fw = Math.max(10, ((R - L) * pct[i]) / 100);
      const g = c.createLinearGradient(L, 0, L + fw, 0);
      g.addColorStop(0, css(col, lead ? 0.62 : 0.3));
      g.addColorStop(1, css(col, lead ? 0.34 : 0.16));
      c.fillStyle = g;
      c.fillRect(L, y, fw, barH);
      c.fillStyle = css(col, lead ? 1 : 0.6);
      c.fillRect(L + fw - 3, y, 3, barH);
      c.restore();
    }
    cutPath(c, L, y, R - L, barH, 12);
    c.strokeStyle = lead ? css(col, 0.9) : 'rgba(255,255,255,0.16)';
    c.lineWidth = lead ? 2 : 1;
    c.stroke();

    const mid = y + barH / 2 + 1;
    c.textBaseline = 'middle';
    // Number and percent on the right
    let right = R - 20;
    if (!d.secret) {
      c.textAlign = 'right';
      c.fillStyle = lead ? css(col) : t.ink;
      setFont(c, 700, 25, t.family);
      c.fillText(`${pct[i]}%`, right, mid);
      right -= 76;
      c.fillStyle = t.sub;
      setFont(c, 600, 17, t.family);
      c.fillText(fmtInt(o.votes), right, mid);
      right -= c.measureText(fmtInt(o.votes)).width + 18;
      // Who voted (never in an anonymous poll: then `faces` is empty)
      const faces = (o.faces ?? []).slice(0, 4);
      for (let k = faces.length - 1; k >= 0; k--) {
        await drawAvatar(c, t, right - 14, mid - 1, 14, faces[k].avatar, faces[k].name, loadAvatar ?? load, col);
        right -= 25;
      }
      if (faces.length) right -= 12;
    }
    c.save();
    softShadow(c);
    c.textAlign = 'left';
    c.textBaseline = 'middle';
    c.fillStyle = t.ink;
    const crown = lead && d.closed ? 30 : 0;
    if (crown) {
      // A small star for the winner
      c.fillStyle = css(GOLD);
      c.beginPath();
      for (let k = 0; k < 10; k++) {
        const a = -Math.PI / 2 + (k * Math.PI) / 5;
        const r = k % 2 ? 5 : 11;
        c.lineTo(L + 30 + Math.cos(a) * r, mid + Math.sin(a) * r);
      }
      c.closePath();
      c.fill();
      c.fillStyle = t.ink;
    }
    const label = fitText(c, cleanName(o.label, `Option ${i + 1}`), right - L - 34 - crown, 23, 15, 700, t.family);
    c.fillText(label.text, L + 20 + crown, mid);
    c.restore();
  }

  c.textBaseline = 'alphabetic';
  c.textAlign = 'left';
  c.fillStyle = t.sub;
  setFont(c, 700, 14, t.family);
  fillSpaced(c, d.footer.toUpperCase(), L, H - 62, 1.6, 'left');
  return canvas.toBuffer('image/png');
}
