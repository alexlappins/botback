import type { ConfigService } from '@nestjs/config';
import { TikTokApiService } from './tiktok-api.service';

const api = (env: Record<string, string>) =>
  new TikTokApiService({ get: (k: string, d?: string) => env[k] ?? d } as unknown as ConfigService);
const keys = { TIKTOK_CLIENT_KEY: 'k', TIKTOK_CLIENT_SECRET: 's', TWITCH_TOKEN_KEY: 't' };

describe('TikTok sandbox gate', () => {
  it('no keys: closed', () => expect(api({}).openFor('1')).toBe(false));
  it('no keys but a test list: still closed', () => expect(api({ TIKTOK_TEST_GUILDS: '1' }).openFor('1')).toBe(false));
  it('keys only: open for everyone', () => expect(api(keys).openFor('1')).toBe(true));
  it('test list: open only there', () => {
    const a = api({ ...keys, TIKTOK_TEST_GUILDS: '1, 2' });
    expect([a.openFor('1'), a.openFor('2'), a.openFor('3')]).toEqual([true, true, false]);
  });
});
