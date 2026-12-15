/**
 * Worker thread: turns a finished ticket PNG into a quiet 4-second looping GIF
 * by drawing small light effects over it (approved loops, see project doc
 * claude/welcome-card-spec.md). Runs off the main thread so the bot keeps
 * answering Discord while the frames are encoded.
 */
import { createCanvas, loadImage, type SKRSContext2D } from '@napi-rs/canvas';
import { join } from 'path';
import { parentPort, workerData } from 'worker_threads';

export interface TicketAnimSpec {
  state: 'normal' | 'last_step' | 'gold' | 'lucky' | 'back';
  /** Width of the filled part of the goal bar in px, or null when there is no bar. */
  fillW: number | null;
  /** True when the bar has a knob (goal not complete). */
  knob: boolean;
  /** Accent colour as "r,g,b". */
  acc: string;
}

interface GifEncoderApi {
  writeFrame(index: Uint8Array, w: number, h: number, opts: Record<string, unknown>): void;
  finish(): void;
  bytes(): Uint8Array;
}
interface GifencApi {
  GIFEncoder(): GifEncoderApi;
  quantize(data: Uint8ClampedArray, max: number, opts?: Record<string, unknown>): number[][];
  applyPalette(data: Uint8ClampedArray, palette: number[][], format?: string): Uint8Array;
}

const W = 1024;
const H = 400;
const FRAMES = 50;
const DELAY = 80; // 50 × 80 ms = 4 s loop
const TRANSPARENT = 255;

const BAR_X = 292;
const BAR_Y = 242;
const BAR_H = 20;
const AV_X = 164;
const AV_Y = 200;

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

function drawEffects(c: SKRSContext2D, spec: TicketAnimSpec, p: number): void {
  // 1) Highlight travelling round the avatar ring
  c.save();
  c.translate(AV_X, AV_Y);
  c.rotate(p * Math.PI * 2 - Math.PI / 2);
  c.lineCap = 'round';
  for (const [span, alpha, width] of [
    [0.5, 0.16, 9],
    [0.32, 0.3, 8],
    [0.16, 0.55, 6],
  ] as const) {
    c.strokeStyle = `rgba(255,255,255,${alpha})`;
    c.lineWidth = width;
    c.beginPath();
    c.arc(0, 0, 100, -span, span);
    c.stroke();
  }
  c.restore();

  // 2) Light running along the filled part of the goal bar (first 60% of the loop)
  if (spec.fillW !== null && spec.fillW > 24 && p < 0.6) {
    const q = p / 0.6;
    const band = 150;
    const sx = BAR_X - band + (spec.fillW + band) * q;
    c.save();
    c.beginPath();
    c.roundRect(BAR_X, BAR_Y, spec.fillW, BAR_H, 10);
    c.clip();
    const g = c.createLinearGradient(sx, 0, sx + band, 0);
    g.addColorStop(0, 'rgba(255,255,255,0)');
    g.addColorStop(0.5, 'rgba(255,255,255,0.6)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    c.fillStyle = g;
    c.fillRect(BAR_X, BAR_Y, spec.fillW, BAR_H);
    c.restore();
  }

  // 3) Thin ring spreading from the knob (twice per loop on the last step)
  if (spec.fillW !== null && spec.knob) {
    const cycles = spec.state === 'last_step' ? 2 : 1;
    const q = (p * cycles) % 1;
    if (q < 0.6) {
      const k = q / 0.6;
      c.beginPath();
      c.arc(BAR_X + spec.fillW, BAR_Y + BAR_H / 2, 15 + 17 * k, 0, Math.PI * 2);
      c.strokeStyle = `rgba(${spec.acc},${(0.7 * (1 - k)).toFixed(3)})`;
      c.lineWidth = 2.5;
      c.stroke();
    }
  }

  // 4) Gold: a soft shimmer crossing the whole ticket
  if (spec.state === 'gold' && p < 0.7) {
    const q = p / 0.7;
    const band = 180;
    const sx = 40 - band + (944 + band) * q;
    c.save();
    c.beginPath();
    c.roundRect(40, 40, 944, 320, 26);
    c.clip();
    c.transform(1, 0, -0.35, 1, 70, 0);
    const g = c.createLinearGradient(sx, 0, sx + band, 0);
    g.addColorStop(0, 'rgba(255,255,255,0)');
    g.addColorStop(0.5, 'rgba(255,255,255,0.3)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    c.fillStyle = g;
    c.fillRect(sx, 0, band, H);
    c.restore();
  }

  // 5) Lucky member: three sparkles twinkle in turn
  if (spec.state === 'lucky') {
    const pts: Array<[number, number, number]> = [
      [643, 77, 15],
      [597, 105, 9],
      [663, 311, 11],
    ];
    pts.forEach(([x, y, r], i) => {
      const s = Math.sin(Math.PI * 2 * (p - i / 3));
      if (s <= 0) return;
      c.fillStyle = `rgba(255,255,255,${(0.85 * s * s).toFixed(3)})`;
      spark(c, x, y, r * (1 + 0.35 * s));
    });
  }

  // 6) Returning member: one more ring spreads from the second ring and fades
  if (spec.state === 'back') {
    c.beginPath();
    c.arc(AV_X, AV_Y, 118 + 24 * p, 0, Math.PI * 2);
    c.strokeStyle = `rgba(255,255,255,${(0.5 * (1 - p)).toFixed(3)})`;
    c.lineWidth = 2.5;
    c.stroke();
  }
}

async function run(): Promise<void> {
  const { png, spec, vendorDir } = workerData as { png: Uint8Array; spec: TicketAnimSpec; vendorDir: string };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const gifenc = require(join(vendorDir, 'gifenc.js')) as GifencApi;

  const base = await loadImage(Buffer.from(png));
  const canvas = createCanvas(W, H);
  const c = canvas.getContext('2d');

  c.drawImage(base, 0, 0, W, H);
  // One palette for the whole loop: stable colours and a fast encode.
  const palette = gifenc.quantize(c.getImageData(0, 0, W, H).data, 255, { format: 'rgb565' });
  while (palette.length < 256) palette.push([0, 0, 0]);

  const gif = gifenc.GIFEncoder();
  let prev: Uint8Array | null = null;
  for (let i = 0; i < FRAMES; i++) {
    c.drawImage(base, 0, 0, W, H);
    if (i > 0) drawEffects(c, spec, i / FRAMES); // frame 0 is the plain, fully readable ticket
    const index = gifenc.applyPalette(c.getImageData(0, 0, W, H).data, palette, 'rgb565');
    let out = index;
    if (prev) {
      // Pixels that did not change become transparent — keeps the file small.
      out = new Uint8Array(index.length);
      for (let k = 0; k < index.length; k++) out[k] = index[k] === prev[k] ? TRANSPARENT : index[k];
    }
    gif.writeFrame(out, W, H, {
      palette: i === 0 ? palette : undefined,
      delay: DELAY,
      repeat: 0,
      transparent: i > 0,
      transparentIndex: TRANSPARENT,
      dispose: 1,
    });
    prev = index;
  }
  gif.finish();
  const bytes = gif.bytes();
  parentPort?.postMessage({ ok: true, gif: bytes }, [bytes.buffer as ArrayBuffer]);
}

if (parentPort) {
  run().catch((e: Error) => parentPort?.postMessage({ ok: false, error: e.message }));
}
