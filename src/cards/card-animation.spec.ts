import { fetchCardBackground, isGifBuffer, isGifUrl } from './card-animation';
import { withGifSlot } from './gif-slot';

describe('animated card backgrounds', () => {
  it('recognises GIF urls and bytes', () => {
    expect(isGifUrl('https://lvl-up.bot/api/uploads/a.gif')).toBe(true);
    expect(isGifUrl('https://cdn.example.com/a.GIF?size=2')).toBe(true);
    expect(isGifUrl('https://lvl-up.bot/api/uploads/a.jpg')).toBe(false);
    expect(isGifUrl(null)).toBe(false);
    expect(isGifBuffer(Buffer.from('GIF89a......'))).toBe(true);
    expect(isGifBuffer(Buffer.from('\x89PNG....'))).toBe(false);
  });

  it('never fetches http or private addresses', async () => {
    const spy = jest.spyOn(global, 'fetch');
    for (const url of [
      'http://lvl-up.bot/a.gif',
      'https://localhost/a.gif',
      'https://127.0.0.1/a.gif',
      'https://169.254.169.254/a.gif',
      'https://10.0.0.5/a.gif',
      'https://192.168.1.2/a.gif',
      'https://[::1]/a.gif',
    ]) {
      expect(await fetchCardBackground(url)).toBeNull();
    }
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('runs one GIF job at a time and drops extra waiters', async () => {
    let release!: () => void;
    const first = withGifSlot(
      1,
      () => new Promise<string>((r) => (release = () => r('a'))),
    );
    const second = withGifSlot(1, async () => 'b');
    const third = await withGifSlot(1, async () => 'c'); // queue full → null right away
    expect(third).toBeNull();
    release();
    expect(await first).toBe('a');
    expect(await second).toBe('b');
  });
});
