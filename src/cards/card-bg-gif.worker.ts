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
      while (palette.length < 256) palette.push([0, 0, 0]);
    }
    const index = gifenc.applyPalette(rgba, palette, 'rgb565');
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
