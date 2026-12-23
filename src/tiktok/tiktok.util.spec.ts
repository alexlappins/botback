import {
  FOLLOWER_MILESTONES,
  VIEW_MILESTONES,
  clock,
  compact,
  defuse,
  fillTemplate,
  parseUsername,
  pingText,
  pulseDue,
  reachedMilestone,
  spanText,
} from './tiktok.util';

describe('tiktok.util', () => {
  it('rounds down, never up', () => {
    expect([0, 999, 1000, 12_849, 99_999, 999_999, 1_250_000, 2_000_000_000].map(compact)).toEqual(['0', '999', '1K', '12.8K', '99.9K', '999K', '1.2M', '2B']);
  });
  it('finds the highest passed milestone', () => {
    expect(reachedMilestone(999, VIEW_MILESTONES)).toBe(0);
    expect(reachedMilestone(1000, VIEW_MILESTONES)).toBe(1000);
    expect(reachedMilestone(240_000, VIEW_MILESTONES)).toBe(100_000);
    expect(reachedMilestone(99, FOLLOWER_MILESTONES)).toBe(0);
  });
  it('formats time', () => {
    expect([clock(34), clock(75), clock(3725)]).toEqual(['0:34', '1:15', '1:02:05']);
    expect([spanText(20_000), spanText(130 * 60_000), spanText(3 * 86_400_000)]).toEqual(['1 min', '2 h 10 min', '3 days']);
  });
  it('captions cannot ping', () => {
    for (const s of ['@everyone', '@here', '<@&123456>', '<@123456>', 'hi @everyone\n@here']) expect(defuse(s)).not.toMatch(/@everyone|@here|<@/);
  });
  it('reads usernames and links', () => {
    expect(['@Luna.Plays', 'luna_plays', 'https://www.tiktok.com/@luna?lang=en', 'tiktok.com/@luna/video/1'].map(parseUsername)).toEqual([
      'luna.plays',
      'luna_plays',
      'luna',
      'luna',
    ]);
    expect(['', 'a', 'https://evil.com/@luna', 'two words', 5].map(parseUsername)).toEqual([null, null, null, null, null]);
  });
  it('builds pings and templates', () => {
    expect(pingText('role', '42')).toBe('<@&42>');
    expect(pingText('role', null)).toBe('');
    expect(fillTemplate('{ping} New from {creator} {what}', { ping: '', creator: 'Luna' })).toBe('New from Luna {what}');
  });
  it('refreshes often at first, then rarely, then never', () => {
    const h = 3_600_000;
    const t0 = new Date(0);
    expect(pulseDue(t0, null, 10 * 60_000, 72)).toBe(true);
    expect(pulseDue(t0, new Date(5 * h), 5.5 * h, 72)).toBe(false);
    expect(pulseDue(t0, new Date(5 * h), 6 * h, 72)).toBe(true);
    expect(pulseDue(t0, new Date(30 * h), 32 * h, 72)).toBe(false);
    expect(pulseDue(t0, null, 73 * h, 72)).toBe(false);
    expect(pulseDue(t0, null, 23 * h, 24)).toBe(true);
    expect(pulseDue(t0, null, 25 * h, 24)).toBe(false);
  });
});
