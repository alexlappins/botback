import { cleanGames, gameSpans, gameWanted, parseKick } from './kick.util';

describe('kick util', () => {
  it('reads links and names', () => {
    expect(parseKick('https://kick.com/Luna_Plays?x=1')).toBe('luna_plays');
    expect(parseKick('kick.com/luna/videos')).toBe('luna');
    expect(parseKick('@Luna')).toBe('luna');
    for (const bad of ['https://evil.com/luna', 'https://kick.com/browse', 'kick.com', 'a b', '', 5, '../x']) expect(parseKick(bad)).toBeNull();
  });
  it('adds up time per game', () => {
    const t = (m: number) => new Date(Date.UTC(2026, 0, 1, 10, m));
    const g = [
      { name: 'Just Chatting', from: t(1).toISOString() },
      { name: 'Rust', from: t(20).toISOString() },
      { name: 'Just Chatting', from: t(50).toISOString() },
    ];
    expect(gameSpans(g, t(0), t(59))).toEqual([
      { name: 'Just Chatting', ms: 29 * 60_000 },
      { name: 'Rust', ms: 30 * 60_000 },
    ]);
    expect(gameSpans([], t(0), t(5))).toEqual([]);
  });
  it('matches games by whole words', () => {
    expect(gameWanted([], 'Rust')).toBe(true);
    expect(gameWanted(['minecraft'], 'Minecraft')).toBe(true);
    expect(gameWanted(['gta'], 'GTA V')).toBe(true);
    expect(gameWanted(['rust'], 'Trust Issues')).toBe(false);
    expect(gameWanted(['!!'], 'Rust')).toBe(false);
    expect(cleanGames([' Rust ', 'rust', 3, ''])).toEqual(['Rust']);
  });
});
