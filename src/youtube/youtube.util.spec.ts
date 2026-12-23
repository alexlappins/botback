import { ANNOUNCE_AHEAD_MS, feedVideoIds, isoSeconds, parseChannel, upcomingDue } from './youtube.util';

describe('youtube.util', () => {
  it('reads durations', () => {
    expect(['PT34S', 'PT18M42S', 'PT1H2M3S', 'P1DT1S', 'P0D', '', null].map(isoSeconds)).toEqual([34, 1122, 3723, 86_401, 0, 0, 0]);
  });
  it('reads channel links', () => {
    const id = 'UCBR8-60-B28hp2BmDPdntcQ';
    expect(parseChannel(id)).toEqual({ id });
    expect(parseChannel(`https://www.youtube.com/channel/${id}/videos`)).toEqual({ id });
    expect(['@luna', 'luna', 'youtube.com/@luna', 'https://m.youtube.com/@luna/streams?x=1', 'https://youtube.com/c/luna'].map(parseChannel)).toEqual(
      Array(5).fill({ handle: 'luna' }),
    );
    expect(parseChannel('https://www.youtube.com/@%D0%BB%D1%83%D0%BD%D0%B0')).toEqual({ handle: 'луна' });
    expect(parseChannel('youtube.com/user/old')).toEqual({ user: 'old' });
    expect(['', 'two words', 'https://evil.com/@luna', 'https://youtube.com/watch?v=abc', 'https://youtube.com.evil.com/@luna', 7].map(parseChannel)).toEqual(
      Array(6).fill(null),
    );
  });
  it('finds video ids in a push', () => {
    expect(feedVideoIds('<yt:videoId>dQw4w9WgXcQ</yt:videoId><yt:videoId>dQw4w9WgXcQ</yt:videoId><at:deleted-entry ref="yt:video:aaaaaaaaaaa"/>')).toEqual([
      'dQw4w9WgXcQ',
      'aaaaaaaaaaa',
    ]);
  });
  it('asks about streams often only around the start', () => {
    const now = 10 * ANNOUNCE_AHEAD_MS;
    const at = (startIn: number, checkedAgo: number) => upcomingDue(new Date(now + startIn), new Date(now - checkedAgo), now);
    expect(at(5 * 60_000, 60_000)).toBe(true);
    expect(at(-3_600_000, 60_000)).toBe(true);
    expect(at(3 * 3_600_000, 60_000)).toBe(false);
    expect(at(3 * 3_600_000, 3_600_000)).toBe(true);
    expect(at(300 * 86_400_000, 3_600_000)).toBe(false);
    expect(at(-2 * 86_400_000, 60_000)).toBe(false);
  });
});
