import { join } from 'path';
import { Worker } from 'worker_threads';

import { withGifSlot } from './gif-slot';
import type { CardBgGifInput } from './card-bg-gif.worker';

const TIMEOUT_MS = 20_000;
/** Cards wait behind at most one job; otherwise they go out still. */
const MAX_WAITING = 1;
/** Discord refuses larger bot uploads on unboosted servers; above this the still card is sent. */
export const MAX_GIF_BYTES = 8 * 1024 * 1024;
const MAX_BG_BYTES = 15 * 1024 * 1024;
const BG_TTL_MS = 30 * 60 * 1000;
const BG_CACHE_SIZE = 6;

const bgCache = new Map<string, { bytes: Buffer | null; at: number }>();

export function isGifUrl(url: string | null | undefined): url is string {
  return !!url && /\.gif(?:[?#].*)?$/i.test(url);
}

export function isGifBuffer(buf: Buffer): boolean {
  return buf.length > 6 && buf.toString('ascii', 0, 4) === 'GIF8';
}

function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.internal') ||
    h.endsWith('.local')
  )
    return true;
  if (/^(127|10|0)\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h))
    return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (
    h === '::1' ||
    h.startsWith('fc') ||
    h.startsWith('fd') ||
    h.startsWith('fe80')
  )
    return h.includes(':');
  return false;
}

/** Background GIF bytes, cached for 30 min. Null when it cannot be fetched or is not a GIF. */
export async function fetchCardBackground(url: string): Promise<Buffer | null> {
  const hit = bgCache.get(url);
  if (hit && Date.now() - hit.at < BG_TTL_MS) return hit.bytes;
  let bytes: Buffer | null = null;
  try {
    // Owners set this URL; only public https addresses are fetched (no internal hosts, no redirects).
    const u = new URL(url);
    if (u.protocol !== 'https:' || isPrivateHost(u.hostname)) return null;
    const res = await fetch(url, {
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
    });
    const len = Number(res.headers.get('content-length') ?? 0);
    if (res.ok && len <= MAX_BG_BYTES) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length <= MAX_BG_BYTES && isGifBuffer(buf)) bytes = buf;
    }
  } catch {
    bytes = null;
  }
  if (bgCache.size >= BG_CACHE_SIZE)
    bgCache.delete(bgCache.keys().next().value as string);
  bgCache.set(url, { bytes, at: Date.now() });
  return bytes;
}

/**
 * Lays a card drawn without its backdrop over every frame of an animated background.
 * Null whenever the GIF cannot be made in time or is too big — the caller then sends the still card.
 */
export async function animateCardBackground(
  fg: Buffer,
  bg: Buffer,
  opts: {
    W: number;
    H: number;
    bgColor: string | null;
    overlayOpacity: number | null;
  },
): Promise<Buffer | null> {
  try {
    const gif = await withGifSlot(MAX_WAITING, () => runWorker(fg, bg, opts));
    return gif && gif.length <= MAX_GIF_BYTES ? gif : null;
  } catch {
    return null;
  }
}

function runWorker(
  fg: Buffer,
  bg: Buffer,
  opts: {
    W: number;
    H: number;
    bgColor: string | null;
    overlayOpacity: number | null;
  },
): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let done = false;
    const data: CardBgGifInput = {
      fg: new Uint8Array(fg),
      bg: new Uint8Array(bg),
      ...opts,
      vendorDir: join(__dirname, '..', 'assets', 'vendor'),
    };
    const worker = new Worker(join(__dirname, 'card-bg-gif.worker.js'), {
      workerData: data,
      resourceLimits: { maxOldGenerationSizeMb: 192 },
    });
    const finish = (value: Buffer | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void worker.terminate().catch(() => null);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), TIMEOUT_MS);
    worker.once('message', (m: { ok: boolean; gif?: Uint8Array }) =>
      finish(m.ok && m.gif && m.gif.length > 100 ? Buffer.from(m.gif) : null),
    );
    worker.once('error', () => finish(null));
    worker.once('exit', () => finish(null));
  });
}
