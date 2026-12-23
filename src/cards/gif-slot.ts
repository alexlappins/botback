/**
 * One GIF job at a time for the whole bot (welcome tickets and animated card backgrounds share it).
 * The server has one CPU: two encoders at once would slow both and the bot's replies.
 * When the queue is full the caller gets null right away and sends its still image instead.
 */
let running = false;
const waiting: Array<() => void> = [];

export async function withGifSlot<T>(
  maxWaiting: number,
  job: () => Promise<T>,
): Promise<T | null> {
  if (running) {
    if (waiting.length >= maxWaiting) return null;
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  running = true;
  try {
    return await job();
  } finally {
    running = false;
    waiting.shift()?.();
  }
}
