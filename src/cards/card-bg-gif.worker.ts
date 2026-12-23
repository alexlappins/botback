/**
 * Worker thread: lays a finished card (drawn without its backdrop, PNG with transparency)
 * over every frame of an animated GIF background and encodes the result as a GIF.
 * Runs off the main thread so the bot keeps answering Discord while frames are encoded.
 */
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { join } from 'path';
import { parentPort, workerData } from 'worker_threads';

import { paintCardBackdrop } from './card-kit';

export interface CardBgGifInput {
  /** Card drawn without backdrop, PNG with alpha, exactly W×H. */
  fg: Uint8Array;
  /** Background GIF bytes. */
  bg: Uint8Array;
  W: number;
  H: number;
  bgColor: string | null;
  overlayOpacity: number | null;
  vendorDir: string;
}

interface GifReaderApi {
  width: number;
  height: number;
  numFrames(): number;
  frameInfo(i: number): {
    x: number;
    y: number;
    width: number;
    height: number;
    delay: number;
    disposal: number;
  };
  decodeAndBlitFrameRGBA(i: number, pixels: Uint8ClampedArray): void;
}
interface GifEncoderApi {
  writeFrame(
    index: Uint8Array,
    w: number,
    h: number,
    opts: Record<string, unknown>,
  ): void;
  finish(): void;
  bytes(): Uint8Array;
}
interface GifencApi {
  GIFEncoder(): GifEncoderApi;
  quantize(
    data: Uint8ClampedArray,
    max: number,
    opts?: Record<string, unknown>,
  ): number[][];
  applyPalette(
    data: Uint8ClampedArray,
    palette: number[][],
    format?: string,
  ): Uint8Array;
}

/** Longest loop we encode; longer GIFs are cut (keeps time and file size bounded). */
export const MAX_FRAMES = 60;
const TRANSPARENT = 255;

/** 8×8 Bayer matrix, centred on 0 (−0.5…0.5). */
const BAYER8 = (() => {
  const m = [
    0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36,
    14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41,
    51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55,
    23, 61, 29, 53, 21,
  ];
  return Float32Array.from(m, (v) => (v + 0.5) / 64 - 0.5);
})();

/**
 * Ordered dither: a fixed per-pixel nudge before mapping to the palette, so gradients and glows
 * blend instead of breaking into bands. The pattern is the same in every frame, so unchanged
 * pixels stay identical (no shimmer, small files).
 */
function dither(
  src: Uint8ClampedArray,
  W: number,
  H: number,
  strength: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(src.length);
  for (let y = 0; y < H; y++) {
    const row = (y & 7) * 8;
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const d = BAYER8[row + (x & 7)] * strength;
      out[i] = src[i] + d;
      out[i + 1] = src[i + 1] + d;
      out[i + 2] = src[i + 2] + d;
      out[i + 3] = 255;
    }
  }
  return out;
}
/** Nudge size in 0–255 units: about one step of the palette in a smooth gradient. */
const DITHER = 14;

async function run(): Promise<void> {
  const input = workerData as CardBgGifInput;
  const { W, H } = input;
  /* eslint-disable @typescript-eslint/no-require-imports */
  const gifenc = require(join(input.vendorDir, 'gifenc.js')) as GifencApi;
  const { GifReader } = require(join(input.vendorDir, 'omggif.js')) as {
    GifReader: new (buf: Uint8Array) => GifReaderApi;
  };
  /* eslint-enable @typescript-eslint/no-require-imports */

  const reader = new GifReader(input.bg);
  const frames = Math.min(reader.numFrames(), MAX_FRAMES);
  if (frames < 2) {
    parentPort?.postMessage({ ok: false, error: 'not animated' });
    return;
  }

  const fg = await loadImage(Buffer.from(input.fg));
  const src = createCanvas(reader.width, reader.height);
  const sc = src.getContext('2d');
  const srcData = sc.createImageData(reader.width, reader.height);
  const pixels = srcData.data;

  const out = createCanvas(W, H);
  const c = out.getContext('2d');

  const gif = gifenc.GIFEncoder();
  let palette: number[][] | null = null;
  let prev: Uint8Array | null = null;
  let prevInfo: ReturnType<GifReaderApi['frameInfo']> | null = null;

  for (let i = 0; i < frames; i++) {
    // Disposal "restore to background" of the previous frame: clear its rectangle.
    if (prevInfo && prevInfo.disposal === 2) {
      for (let y = prevInfo.y; y < prevInfo.y + prevInfo.height; y++) {
        pixels.fill(
          0,
          (y * reader.width + prevInfo.x) * 4,
          (y * reader.width + prevInfo.x + prevInfo.width) * 4,
        );
      }
    }
    const info = reader.frameInfo(i);
    reader.decodeAndBlitFrameRGBA(i, pixels);
    sc.putImageData(srcData, 0, 0);
    prevInfo = info;

    paintCardBackdrop(c, src, input.bgColor, input.overlayOpacity, W, H, true);
    c.drawImage(fg, 0, 0, W, H);

    const rgba = c.getImageData(0, 0, W, H).data;
    if (!palette) {
      // One palette for the whole loop: stable colours and a fast encode.
      palette = gifenc.quantize(rgba, 255, { format: 'rgb565' });
      // Index 255 means "unchanged" in later frames: fill spare slots with a copy of colour 0, so a
      // pixel never lands on 255 by accident (ties go to the lower index).
      while (palette.length < 256) palette.push([...palette[0]]);
    }
    const index = gifenc.applyPalette(
      dither(rgba, W, H, DITHER),
      palette,
      'rgb565',
    );
    let frame = index;
    if (prev) {
      // Pixels that did not change become transparent — keeps the file small.
      frame = new Uint8Array(index.length);
      for (let k = 0; k < index.length; k++)
        frame[k] = index[k] === prev[k] ? TRANSPARENT : index[k];
    }
    // GIF delays are in 1/100 s; browsers treat 0–1 as 100 ms, so do we.
    const delay = info.delay >= 2 ? info.delay * 10 : 100;
    gif.writeFrame(frame, W, H, {
      palette: i === 0 ? palette : undefined,
      delay,
      repeat: 0,
      transparent: i > 0,
      transparentIndex: TRANSPARENT,
      dispose: 1,
    });
    prev = index;
  }
  gif.finish();
  const bytes = gif.bytes();
  parentPort?.postMessage({ ok: true, gif: bytes }, [
    bytes.buffer as ArrayBuffer,
  ]);
}

if (parentPort) {
  run().catch((e: Error) =>
    parentPort?.postMessage({ ok: false, error: e.message }),
  );
}
