import { ChannelType, DiscordAPIError, PermissionFlagsBits } from 'discord.js';
import { deliveryEvents, DELIVERY_KINDS, reportDelivery } from '../common/delivery-events';
import { GuildNoticesService } from './guild-notices.service';
import { NOTICE } from './notice-texts';
import { helloChannel, staffChannel } from './owner-channel';
import { cleanPath, cleanSource } from './site-stats.service';

const err = (code: number) => new DiscordAPIError({ code, message: 'x' } as never, code, 403, 'POST', '', {} as never);

function guild(chs: { id: string; name: string; hidden?: boolean; readonly?: boolean }[], o: { memberCount?: number; system?: string } = {}) {
  const me = { id: 'me' };
  const everyone = { id: 'all' };
  const cache = new Map(
    chs.map((c, i) => [
      c.id,
      {
        ...c,
        type: ChannelType.GuildText,
        rawPosition: i,
        permissionsFor: (who: unknown) => ({ has: (p: unknown) => (who === me ? !(c.readonly && Array.isArray(p)) : p === PermissionFlagsBits.ViewChannel && !c.hidden) }),
      },
    ]),
  );
  return { channels: { cache }, members: { me }, roles: { everyone }, memberCount: o.memberCount ?? 50, systemChannel: o.system ? cache.get(o.system) : null, publicUpdatesChannelId: null } as never;
}

describe('where the bot speaks', () => {
  it('big server: the staff channel, small one: the system channel', () => {
    const c = [{ id: '1', name: 'general' }, { id: '2', name: 'mod-chat', hidden: true }];
    expect(helloChannel(guild(c, { system: '1' }))?.id).toBe('2');
    expect(helloChannel(guild(c, { system: '1', memberCount: 2 }))?.id).toBe('1');
  });
  it('never rules or announcements, never a channel it cannot write to', () => {
    expect(helloChannel(guild([{ id: '1', name: 'rules' }, { id: '2', name: 'chat', readonly: true }, { id: '3', name: 'lobby' }]))?.id).toBe('3');
    expect(helloChannel(guild([{ id: '1', name: 'announcements' }]))).toBeNull();
  });
  it('warnings only go where members cannot see them', () => {
    expect(staffChannel(guild([{ id: '1', name: 'mod-log' }]), '1')).toBeNull();
    expect(staffChannel(guild([{ id: '1', name: 'log', hidden: true }]), '1')?.id).toBe('1');
    expect(staffChannel(guild([{ id: '1', name: 'vip-lounge', hidden: true }]))).toBeNull();
  });
});

it('only permission errors are reported', () => {
  const got: unknown[] = [];
  const on = (x: unknown) => got.push(x);
  deliveryEvents.on('failed', on);
  reportDelivery('g', 'levels', 'c', err(50013));
  reportDelivery('g', 'levels', 'c', err(50035));
  reportDelivery('g', 'levels', 'c', new Error('Missing Permissions'));
  reportDelivery('g', 'levels', null, err(50001));
  deliveryEvents.off('failed', on);
  expect(got).toEqual([{ guildId: 'g', kind: 'levels', channelId: 'c' }]);
});

it('texts: five languages, every feature named, valid Discord message', () => {
  const svc = Object.create(GuildNoticesService.prototype);
  svc.frontend = 'https://lvl-up.bot';
  for (const [lang, t] of Object.entries(NOTICE)) {
    for (const k of DELIVERY_KINDS) expect(t.issue.what[k]).toBeTruthy();
    const m = svc.helloMessage({ id: '123456789012345678', preferredLocale: lang });
    const row = m.components[0].toJSON();
    expect(m.embeds[0].toJSON().title).toBe(t.hello.title);
    expect(row.components).toHaveLength(5);
    expect(row.components[0].url).toBe('https://lvl-up.bot/welcome?guild=123456789012345678');
  }
});

it('sources and paths are cleaned', () => {
  expect(cleanSource('www.Google.com')).toBe('google.com');
  expect(cleanSource('')).toBe('direct');
  expect(cleanSource("x' OR 1=1")).toBe('other');
  expect(cleanPath('/docs/twitch?a=1#b')).toBe('/docs/twitch');
  expect(cleanPath('/t/secret-token')).toBe('/other');
  expect(cleanPath('/shop/../../etc')).toBe('/other');
});
