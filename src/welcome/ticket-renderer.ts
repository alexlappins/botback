import { createCanvas, type Image, type SKRSContext2D } from '@napi-rs/canvas';

import {
  type Rgb,
  WHITE,
  cleanName,
  clamp,
  css,
  ensureCardFonts,
  fetchImage,
  fillSpaced,
  fitText,
  fmtInt,
  mix,
  roundRectPath,
  setFont,
} from '../cards/card-kit';
import type { TicketAnimSpec } from '../cards/ticket-animation';
import type { RankCardStyle } from '../leveling/rank-card-renderer.service';
import {
  type Theme,
  buildTheme,
  drawAvatar,
  drawBackground,
  softShadow,
} from '../leveling/rank-sheet-renderer';

/**
 * Welcome "boarding pass" ticket, 1024×400 — the approved R3 design with its
 * six states (project doc claude/welcome-card-spec.md). Colours and font come
 * from the server's rank-card settings, so it works with no artwork at all.
 */

export type TicketState = 'normal' | 'last_step' | 'gold' | 'lucky' | 'back' | 'bye';

export interface TicketGoal {
  /** Caption on the left of the goal row, e.g. "road to 250". */
  label: string;
  current: number;
  target: number;
  /** Next target after a reached goal (gold state), when the owner set auto-step. */
  nextTarget?: number | null;
}

export interface TicketData {
  state: TicketState;
  username: string;
  avatarUrl: string | null;
  serverName: string;
  memberNumber: number;
  /** Date printed on the stub (join date; for "bye" the leave date). */
  date: Date;
  goal: TicketGoal | null;
  firstRank: { name: string; color: string | null } | null;
  /** back: how many times they have joined, and when first. */
  joinCount?: number;
  firstJoined?: Date | null;
  /** bye: time on the server and level, when known. */
  daysOnBoard?: number | null;
  level?: number | null;
  /** Small brand mark for free-plan servers. */
  watermark?: boolean;
}

const W = 1024;
const H = 400;
const TX = 40; // ticket left
const TY = 40;
const TW = 944;
const TH = 320;
const SPLIT = 700; // tear line
const R = 26;
const NOTCH = 20;
const CX = 292; // content left
const BAR_W = 380;
const STUB_CX = 840;
const GOLD: Rgb = { r: 255, g: 214, b: 110 };

interface Look {
  t: Theme;
  hi: string;
  lo: string;
  line: string;
  stub: string;
  ring: Rgb;
  acc: Rgb;
  acc2: Rgb;
}

export async function renderTicket(data: TicketData, style: RankCardStyle): Promise<Buffer> {
  ensureCardFonts();
  const canvas = createCanvas(W, H);
  const c = canvas.getContext('2d');
  const cache = new Map<string, Promise<Image | null>>();
  const load = (url: string): Promise<Image | null> => {
    let p = cache.get(url);
    if (!p) {
      p = fetchImage(url);
      cache.set(url, p);
    }
    return p;
  };
  if (data.avatarUrl) void load(data.avatarUrl);

  const look = buildLook(data, style);
  const { t } = look;
  const bye = data.state === 'bye';

  await drawBackground(c, style, load, W, H);

  // ── Ticket body ──
  drawPart(c, look, 'main');
  if (bye) {
    c.save();
    c.translate(SPLIT, 200);
    c.rotate((3.5 * Math.PI) / 180);
    c.translate(-SPLIT + 18, -200 + 8);
    drawPart(c, look, 'stub');
    drawStub(c, look, data);
    c.restore();
  } else {
    drawPart(c, look, 'stub');
    drawPerforation(c);
    drawStub(c, look, data);
  }

  // ── Avatar ──
  if (data.state === 'back') {
    c.beginPath();
    c.arc(164, 200, 118, 0, Math.PI * 2);
    c.strokeStyle = css(look.ring, 0.75);
    c.lineWidth = 3;
    c.stroke();
  }
  if (bye) c.globalAlpha = 0.9;
  await drawAvatar(c, t, 164, 200, 92, data.avatarUrl, data.username, load, look.ring);
  c.globalAlpha = 1;

  drawMain(c, look, data);

  if (data.watermark) drawWatermark(c);
  return canvas.toBuffer('image/png');
}

/** What the GIF worker needs to animate this ticket; null = this state stays a still image. */
export function ticketAnimSpec(data: TicketData, style: RankCardStyle): TicketAnimSpec | null {
  if (data.state === 'bye') return null;
  const look = buildLook(data, style);
  const goal = data.goal;
  const pct = goal ? clamp(goal.target > 0 ? goal.current / goal.target : 0, 0, 1) : 0;
  return {
    state: data.state,
    fillW: goal ? Math.max(pct > 0 ? 20 : 0, BAR_W * pct) : null,
    knob: Boolean(goal) && pct < 1,
    acc: `${look.acc.r},${look.acc.g},${look.acc.b}`,
  };
}

// ── Colours per state ───────────────────────────────────────

function gray(v: Rgb, keep: number): Rgb {
  const l = 0.299 * v.r + 0.587 * v.g + 0.114 * v.b;
  const f = (x: number) => Math.round((l + (x - l) * keep) * 0.9);
  return { r: f(v.r), g: f(v.g), b: f(v.b) };
}

function buildLook(data: TicketData, style: RankCardStyle): Look {
  const t = buildTheme(style, data.firstRank?.color);
  let look: Look = {
    t,
    hi: t.panelHi,
    lo: t.panelLo,
    line: 'rgba(255,255,255,0.32)',
    stub: css(mix(t.acc2, WHITE, 0.25), 0.2),
    ring: t.rank,
    acc: t.acc,
    acc2: t.acc2,
  };
  if (data.state === 'gold') {
    look = {
      ...look,
      t: { ...t, sub: '#FFE9A8' },
      hi: 'rgba(186,138,30,0.78)',
      lo: 'rgba(104,70,8,0.84)',
      line: css(GOLD),
      stub: 'rgba(255,214,110,0.36)',
      ring: GOLD,
      acc: GOLD,
      acc2: { r: 255, g: 241, b: 184 },
    };
  } else if (data.state === 'lucky') {
    look = { ...look, stub: 'rgba(255,214,110,0.40)', ring: GOLD };
  } else if (data.state === 'bye') {
    const sub = { r: 176, g: 176, b: 184 };
    look = {
      ...look,
      t: { ...t, sub: css(sub) },
      stub: 'rgba(255,255,255,0.10)',
      ring: sub,
      acc: gray(t.acc, 0.25),
      acc2: gray(t.acc2, 0.25),
    };
  }
  return look;
}

// ── Shapes ──────────────────────────────────────────────────

function partPath(c: SKRSContext2D, part: 'main' | 'stub'): void {
  const top = TY;
  const bot = TY + TH;
  c.beginPath();
  if (part === 'main') {
    c.moveTo(TX + R, top);
    c.lineTo(SPLIT - NOTCH, top);
    c.arc(SPLIT, top, NOTCH, Math.PI, Math.PI / 2, true);
    c.lineTo(SPLIT, bot - NOTCH);
    c.arc(SPLIT, bot, NOTCH, -Math.PI / 2, Math.PI, true);
    c.lineTo(TX + R, bot);
    c.arcTo(TX, bot, TX, bot - R, R);
    c.lineTo(TX, top + R);
    c.arcTo(TX, top, TX + R, top, R);
  } else {
    const right = TX + TW;
    c.moveTo(SPLIT + NOTCH, top);
    c.lineTo(right - R, top);
    c.arcTo(right, top, right, top + R, R);
    c.lineTo(right, bot - R);
    c.arcTo(right, bot, right - R, bot, R);
    c.lineTo(SPLIT + NOTCH, bot);
    c.arc(SPLIT, bot, NOTCH, 0, -Math.PI / 2, true);
    c.lineTo(SPLIT, top + NOTCH);
    c.arc(SPLIT, top, NOTCH, Math.PI / 2, 0, true);
  }
  c.closePath();
}

function drawPart(c: SKRSContext2D, look: Look, part: 'main' | 'stub'): void {
  c.save();
  c.shadowColor = 'rgba(6,3,26,0.5)';
  c.shadowBlur = 22;
  c.shadowOffsetY = 16;
  partPath(c, part);
  const g = c.createLinearGradient(0, TY, 0, TY + TH);
  g.addColorStop(0, look.hi);
  g.addColorStop(1, look.lo);
  c.fillStyle = g;
  c.fill();
  c.restore();

  c.save();
  partPath(c, part);
  c.clip();
  if (part === 'stub') {
    c.fillStyle = look.stub;
    c.fillRect(SPLIT, TY, TX + TW - SPLIT, TH);
  }
  // fine diagonal hairlines
  c.strokeStyle = 'rgba(255,255,255,0.04)';
  c.lineWidth = 2;
  c.beginPath();
  const x0 = part === 'main' ? TX : SPLIT;
  const x1 = part === 'main' ? SPLIT : TX + TW;
  for (let x = x0 - TH; x < x1 + TH; x += 11) {
    c.moveTo(x, TY + TH);
    c.lineTo(x + TH, TY);
  }
  c.stroke();
  // top inner highlight
  c.fillStyle = 'rgba(255,255,255,0.20)';
  c.fillRect(x0, TY, x1 - x0, 1.5);
  c.restore();

  partPath(c, part);
  c.strokeStyle = look.line;
  c.lineWidth = 1.5;
  c.stroke();
}

function drawPerforation(c: SKRSContext2D): void {
  for (let y = 72; y <= 330; y += 15) {
    c.beginPath();
    c.arc(SPLIT, y, 3.2, 0, Math.PI * 2);
    c.fillStyle = 'rgba(6,3,26,0.78)';
    c.fill();
    c.strokeStyle = 'rgba(255,255,255,0.22)';
    c.lineWidth = 0.8;
    c.stroke();
  }
}

/** Four-point sparkle drawn as a shape (no font glyph needed). */
function spark(c: SKRSContext2D, x: number, y: number, r: number): void {
  const k = r * 0.24;
  c.beginPath();
  c.moveTo(x, y - r);
  c.quadraticCurveTo(x + k, y - k, x + r, y);
  c.quadraticCurveTo(x + k, y + k, x, y + r);
  c.quadraticCurveTo(x - k, y + k, x - r, y);
  c.quadraticCurveTo(x - k, y - k, x, y - r);
  c.closePath();
  c.fill();
}

// ── Main part ───────────────────────────────────────────────

function drawMain(c: SKRSContext2D, look: Look, data: TicketData): void {
  const { t } = look;
  const s = data.state;
  const goal = s === 'bye' ? null : data.goal;

  c.save();
  softShadow(c);
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';

  // Eyebrow
  const eyebrow =
    s === 'gold'
      ? 'GOAL REACHED'
      : s === 'lucky'
        ? 'LUCKY MEMBER'
        : s === 'back'
          ? 'WELCOME BACK'
          : s === 'bye'
            ? 'SAFE TRAVELS'
            : 'WELCOME ABOARD';
  setFont(c, 600, 15, t.family);
  const decorated = s === 'gold' || s === 'lucky';
  c.fillStyle = decorated ? css(look.acc) : t.sub;
  let ex = CX;
  if (decorated) {
    spark(c, CX + 7, 101, 7);
    ex = CX + 22;
  }
  fillSpaced(c, eyebrow, ex, 107, 3, 'left');
  if (decorated) {
    setFont(c, 600, 15, t.family);
    let w = 0;
    for (const ch of eyebrow) w += c.measureText(ch).width + 3;
    spark(c, ex + w + 8, 101, 7);
  }

  // Name
  const name = fitText(c, cleanName(data.username), BAR_W, 64, 30, 700, t.family);
  c.fillStyle = t.ink;
  c.fillText(name.text, CX - 2, 170);

  if (goal) {
    const pct = clamp(goal.target > 0 ? goal.current / goal.target : 0, 0, 1);
    const left = goal.target - goal.current;
    const label =
      s === 'gold' ? `we hit ${fmtInt(goal.target)}!` : s === 'last_step' ? 'almost there!' : goal.label;
    const right = `${fmtInt(Math.min(goal.current, goal.target))} / ${fmtInt(goal.target)}`;
    setFont(c, 700, 22, t.family);
    const rw = c.measureText(right).width;
    c.textAlign = 'right';
    c.fillStyle = css(look.acc);
    c.fillText(right, CX + BAR_W, 224);
    c.textAlign = 'left';
    const lab = fitText(c, cleanName(label, ''), BAR_W - rw - 18, 22, 14, 700, t.family);
    c.fillStyle = t.ink;
    c.fillText(lab.text, CX, 224);
    c.restore();

    drawBar(c, look, pct, s === 'last_step' || s === 'gold', goal.target);

    c.save();
    softShadow(c);
    c.textAlign = 'left';
    c.textBaseline = 'alphabetic';
    let sub: string;
    let accent = false;
    if (s === 'gold') {
      sub = goal.nextTarget ? `next stop: ${fmtInt(goal.nextTarget)}` : 'goal complete';
      accent = true;
    } else if (s === 'last_step') {
      sub = 'just 1 more to go';
      accent = true;
    } else if (s === 'back') {
      sub = 'good to see you again';
    } else {
      sub = left > 0 ? `${fmtInt(left)} more to go` : 'goal complete';
    }
    setFont(c, 600, 20, t.family);
    c.fillStyle = accent ? css(look.acc) : t.ink;
    c.fillText(sub, CX, 318);
    const sw = c.measureText(sub).width;
    c.fillStyle = css(look.acc);
    spark(c, CX + sw + 14, 311, 6);
  } else if (s === 'bye') {
    setFont(c, 700, 24, t.family);
    c.fillStyle = t.ink;
    c.fillText('thanks for flying with us', CX, 226);
    const bits: string[] = [];
    if (data.daysOnBoard != null && data.daysOnBoard >= 0) {
      bits.push(`${fmtInt(data.daysOnBoard)} ${data.daysOnBoard === 1 ? 'day' : 'days'} on board`);
    }
    if (data.level != null && data.level > 0) bits.push(`level ${data.level}`);
    setFont(c, 600, 21, t.family);
    c.fillStyle = t.ink;
    c.globalAlpha = 0.9;
    if (bits.length) c.fillText(bits.join('  ·  '), CX, 264);
    c.fillStyle = t.sub;
    setFont(c, 600, 20, t.family);
    c.fillText(
      `${fmtInt(data.memberNumber)} ${data.memberNumber === 1 ? 'member' : 'members'} now`,
      CX,
      bits.length ? 302 : 264,
    );
    c.globalAlpha = 1;
  } else {
    // No goal set on this server.
    setFont(c, 700, 24, t.family);
    c.fillStyle = t.ink;
    c.fillText(s === 'back' ? 'good to see you again' : "glad you're here", CX, 226);
    const tail = ' members on board';
    setFont(c, 600, 21, t.family);
    c.fillStyle = css(look.acc);
    const n = fmtInt(data.memberNumber);
    c.fillText(n, CX, 264);
    const nw = c.measureText(n).width;
    c.fillStyle = t.ink;
    c.globalAlpha = 0.9;
    c.fillText(tail, CX + nw, 264);
    c.globalAlpha = 1;
  }

  // Lucky sparkles near the name
  if (s === 'lucky') {
    c.fillStyle = css(GOLD);
    spark(c, 643, 77, 15);
    spark(c, 597, 105, 9);
    spark(c, 663, 311, 11);
  }
  c.restore();

  // Service line
  c.save();
  c.globalAlpha = 0.55;
  c.fillStyle = t.sub;
  c.textBaseline = 'alphabetic';
  setFont(c, 600, 10.5, t.family);
  const no = String(Math.max(0, data.memberNumber)).padStart(6, '0');
  const server = cleanName(data.serverName, 'server').toUpperCase();
  let line = `BOARDING PASS · ${server} · NO. ${no}`;
  const fits = (s2: string): boolean => {
    let w = 0;
    for (const ch of s2) w += c.measureText(ch).width + 3.1;
    return w <= 600;
  };
  if (!fits(line)) {
    const chars = Array.from(server);
    while (chars.length > 3 && !fits(`BOARDING PASS · ${chars.join('')}… · NO. ${no}`)) chars.pop();
    line = `BOARDING PASS · ${chars.join('')}… · NO. ${no}`;
  }
  fillSpaced(c, line, 72, 346, 3.1, 'left');
  c.restore();
}

function drawBar(c: SKRSContext2D, look: Look, pct: number, glow: boolean, target: number): void {
  const { t } = look;
  const y = 242;
  const h = 20;
  // track
  c.save();
  roundRectPath(c, CX, y, BAR_W, h, 10);
  c.fillStyle = t.track;
  c.fill();
  c.clip();
  const sh = c.createLinearGradient(0, y, 0, y + 7);
  sh.addColorStop(0, 'rgba(0,0,0,0.5)');
  sh.addColorStop(1, 'rgba(0,0,0,0)');
  c.fillStyle = sh;
  c.fillRect(CX, y, BAR_W, 7);
  c.restore();
  c.fillStyle = 'rgba(255,255,255,0.14)';
  c.fillRect(CX + 10, y + h, BAR_W - 20, 1);

  const w = Math.max(pct > 0 ? h : 0, BAR_W * pct);
  if (w > 0) {
    c.save();
    if (pct >= 1) {
      c.shadowColor = css(look.acc);
      c.shadowBlur = 16;
    }
    roundRectPath(c, CX, y, w, h, 10);
    const g = c.createLinearGradient(CX, 0, CX + w, 0);
    g.addColorStop(0, css(look.acc2));
    g.addColorStop(1, css(look.acc));
    c.fillStyle = g;
    c.fill();
    c.restore();
    c.save();
    roundRectPath(c, CX, y, w, h, 10);
    c.clip();
    c.fillStyle = 'rgba(255,255,255,0.5)';
    c.fillRect(CX, y, w, 1.5);
    const lo = c.createLinearGradient(0, y + h - 7, 0, y + h);
    lo.addColorStop(0, 'rgba(0,0,0,0)');
    lo.addColorStop(1, 'rgba(0,0,0,0.18)');
    c.fillStyle = lo;
    c.fillRect(CX, y + h - 7, w, 7);
    c.restore();
  }

  // knob
  if (pct < 1) {
    const kx = CX + w;
    const ky = y + h / 2;
    c.save();
    if (glow) {
      c.shadowColor = css(look.acc);
      c.shadowBlur = 20;
    } else {
      c.shadowColor = 'rgba(0,0,0,0.45)';
      c.shadowBlur = 6;
      c.shadowOffsetY = 3;
    }
    c.beginPath();
    c.arc(kx, ky, 13, 0, Math.PI * 2);
    c.fillStyle = '#ffffff';
    c.fill();
    c.restore();
    c.beginPath();
    c.arc(kx, ky, 17, 0, Math.PI * 2);
    c.strokeStyle = 'rgba(255,255,255,0.16)';
    c.lineWidth = 4;
    c.stroke();
    c.beginPath();
    c.arc(kx, ky, 11, 0, Math.PI * 2);
    c.strokeStyle = css(look.acc);
    c.lineWidth = 4;
    c.stroke();
  }

  // scale: six ticks
  c.save();
  c.globalAlpha = 0.75;
  c.fillStyle = t.sub;
  c.textAlign = 'center';
  c.textBaseline = 'alphabetic';
  setFont(c, 600, 11, t.family);
  for (let i = 0; i <= 5; i++) {
    const x = CX + (BAR_W / 5) * i;
    c.fillRect(x - 1, 268, 2, 5);
    c.fillText(tickText(Math.round((target * i) / 5)), x, 286);
  }
  c.restore();
}

function tickText(v: number): string {
  if (v >= 1_000_000) return `${Math.round(v / 100_000) / 10}M`;
  if (v >= 10_000) return `${Math.round(v / 100) / 10}k`;
  return String(v);
}

// ── Stub ────────────────────────────────────────────────────

function drawStub(c: SKRSContext2D, look: Look, data: TicketData): void {
  const { t } = look;
  const s = data.state;
  c.save();
  softShadow(c);
  c.textBaseline = 'alphabetic';

  const label = (text: string, y: number): void => {
    c.fillStyle = t.sub;
    setFont(c, 600, 13, t.family);
    fillSpaced(c, text, STUB_CX, y, 2.6, 'center');
  };
  const value = (text: string, y: number, accent: boolean): void => {
    const v = fitText(c, text, 216, 26, 14, 700, t.family);
    c.textAlign = 'center';
    c.fillStyle = accent ? css(look.acc) : t.ink;
    c.fillText(v.text, STUB_CX, y);
  };

  if (s === 'bye') {
    // The member's own number is not known when they leave — print when they boarded.
    label('BOARDED', 88);
    const when = fitText(c, data.firstJoined ? longDate(data.firstJoined) : '—', 216, 34, 18, 700, t.family);
    c.textAlign = 'center';
    c.fillStyle = t.ink;
    c.fillText(when.text, STUB_CX, 140);
  } else {
    label('MEMBER', 88);
    const num = fitText(c, `#${fmtInt(data.memberNumber)}`, 220, 64, 30, 700, t.family);
    c.textAlign = 'center';
    c.fillStyle = css(look.acc);
    c.fillText(num.text, STUB_CX, 152);
  }

  if (s === 'gold') {
    c.restore();
    stamp(c, look, STUB_CX, 254, 58, ['GOLDEN', 'TICKET', `★ ${tickText(data.goal?.target ?? 0)} ★`], 16);
    return;
  }
  if (s === 'bye') {
    c.restore();
    stamp(c, look, STUB_CX, 250, 52, ['USED', shortDate(data.date)], 17);
    return;
  }

  if (s === 'lucky') {
    c.restore();
    c.save();
    c.shadowColor = css(GOLD, 0.5);
    c.shadowBlur = 16;
    roundRectPath(c, 740, 186, 200, 46, 23);
    const g = c.createLinearGradient(740, 0, 940, 0);
    g.addColorStop(0, '#FFF1B8');
    g.addColorStop(1, css(GOLD));
    c.fillStyle = g;
    c.fill();
    c.restore();
    c.save();
    c.textBaseline = 'middle';
    const pill = fitText(c, `${ordinal(data.memberNumber)} member`, 176, 22, 14, 700, t.family);
    c.textAlign = 'center';
    c.fillStyle = '#3a2a06';
    c.fillText(pill.text, STUB_CX, 210);
    c.restore();
    c.save();
    softShadow(c);
    c.textBaseline = 'alphabetic';
    if (data.firstRank) {
      label('FIRST RANK', 270);
      value(cleanName(data.firstRank.name, ''), 302, true);
    } else {
      label('JOINED', 270);
      value(longDate(data.date), 302, false);
    }
    c.restore();
    return;
  }

  if (s === 'back') {
    label('FLIGHT', 196);
    value(ordinal(Math.max(2, data.joinCount ?? 2)), 228, true);
    if (data.firstJoined) {
      label('FIRST JOINED', 270);
      value(longDate(data.firstJoined), 302, false);
    }
    c.restore();
    return;
  }

  label('JOINED', 196);
  value(longDate(data.date), 228, false);
  if (data.firstRank) {
    label('FIRST RANK', 270);
    value(cleanName(data.firstRank.name, ''), 302, true);
  }
  c.restore();
}

function stamp(
  c: SKRSContext2D,
  look: Look,
  cx: number,
  cy: number,
  r: number,
  lines: string[],
  px: number,
): void {
  c.save();
  c.translate(cx, cy);
  c.rotate((-14 * Math.PI) / 180);
  c.globalAlpha = 0.92;
  c.strokeStyle = css(look.acc);
  c.lineWidth = 2;
  c.beginPath();
  c.arc(0, 0, r, 0, Math.PI * 2);
  c.stroke();
  c.beginPath();
  c.arc(0, 0, r - 5, 0, Math.PI * 2);
  c.stroke();
  c.fillStyle = css(look.acc);
  c.textBaseline = 'middle';
  const lh = px * 1.25;
  lines.forEach((ln, i) => {
    let size = px;
    setFont(c, 700, size, look.t.family);
    while (size > 9 && c.measureText(ln).width + ln.length * 1.4 > (r - 10) * 1.75) {
      size -= 1;
      setFont(c, 700, size, look.t.family);
    }
    fillSpaced(c, ln, 0, (i - (lines.length - 1) / 2) * lh + 1, 1.4, 'center');
  });
  c.restore();
}

function drawWatermark(c: SKRSContext2D): void {
  const text = 'via lvl-up.studio';
  c.save();
  c.font = '12px sans-serif';
  c.textAlign = 'right';
  c.textBaseline = 'bottom';
  c.globalAlpha = 0.55;
  c.fillStyle = '#000000';
  c.fillText(text, W - 11, H - 9);
  c.fillStyle = '#ffffff';
  c.fillText(text, W - 12, H - 10);
  c.restore();
}

// ── Text helpers ────────────────────────────────────────────

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function longDate(d: Date): string {
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function shortDate(d: Date): string {
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()].toUpperCase()}`;
}

export function ordinal(n: number): string {
  const v = Math.abs(n) % 100;
  const suffix = v >= 11 && v <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][v % 10] ?? 'th');
  return `${fmtInt(n)}${suffix}`;
}
