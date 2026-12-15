import { join } from 'path';
import { Worker } from 'worker_threads';

import type { TicketAnimSpec } from './ticket-gif.worker';

export type { TicketAnimSpec };

const TIMEOUT_MS = 12_000;
const MAX_WAITING = 2;

let running = false;
const waiting: Array<() => void> = [];

/**
 * Animated (GIF) version of a rendered ticket. Returns null whenever the GIF
 * cannot be produced in time — busy queue, timeout, worker error — and the
 * caller then sends the static PNG it already has.
 */
export async function animateTicket(png: Buffer, spec: TicketAnimSpec): Promise<Buffer | null> {
  if (running) {
    if (waiting.length >= MAX_WAITING) return null; // join burst: stay static
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  running = true;
  try {
    return await runWorker(png, spec);
  } catch {
    return null;
  } finally {
    running = false;
    waiting.shift()?.();
  }
}

function runWorker(png: Buffer, spec: TicketAnimSpec): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let done = false;
    const worker = new Worker(join(__dirname, 'ticket-gif.worker.js'), {
      workerData: { png: new Uint8Array(png), spec, vendorDir: join(__dirname, '..', 'assets', 'vendor') },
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

export function isGif(buf: Buffer): boolean {
  return buf.length > 6 && buf.toString('ascii', 0, 4) === 'GIF8';
}
