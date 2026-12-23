import { DiscordEntitlementsService } from '../discord-entitlements.service';
import { PremiumTrialService } from './premium-trial.service';
import { TRIAL_TEXT, trialDate, trialLang } from './trial-texts';

describe('gift texts', () => {
  it('every language has every text, and no message is longer than Discord allows', () => {
    for (const [lang, tx] of Object.entries(TRIAL_TEXT)) {
      expect(tx.perks).toHaveLength(5);
      const welcome = [tx.welcomeIntro('21 January 2027'), ...tx.perks.map((p) => p.join(' ')), tx.nothingLost('x'), tx.nothingLostText, tx.price].join('\n');
      expect(welcome.length).toBeLessThan(4096);
      expect(tx.welcomeTitle.length).toBeLessThan(256);
      for (const b of [tx.btnKeep, tx.btnWhat, tx.btnMonth, tx.btnYear, tx.btnBack]) expect(b.length).toBeLessThanOrEqual(80);
      expect(tx.endText('Cozy').length).toBeGreaterThan(20);
      expect(lang).toMatch(/^(en|uk|ru|es|pt)$/);
    }
  });
  it('picks the server language, English otherwise', () => {
    expect(trialLang('uk')).toBe('uk');
    expect(trialLang('pt-BR')).toBe('pt');
    expect(trialLang('de')).toBe('en');
    expect(trialLang(null)).toBe('en');
    expect(trialDate(new Date('2027-01-21T12:00:00Z'), 'en')).toContain('2027');
  });
});

function trialService(over: { trial?: unknown; premium?: boolean } = {}) {
  const calls: { setPremium: unknown[]; inserted: unknown[] } = { setPremium: [], inserted: [] };
  const svc = new PremiumTrialService(
    { guilds: { cache: new Map() } } as never,
    { get: (_k: string, d: string) => d } as never,
    { isPremium: async () => over.premium ?? false, setPremium: async (...a: unknown[]) => calls.setPremium.push(a) } as never,
    { findOne: async () => over.trial ?? null, insert: async (r: unknown) => calls.inserted.push(r), update: async () => undefined } as never,
    { findOne: async () => null } as never,
    { save: async () => undefined, create: (x: unknown) => x } as never,
    { query: async () => [] } as never,
    { premiumButton: () => null } as never,
  );
  return { svc, calls };
}

describe('gift Premium', () => {
  it('gives 30 days once, with no card', async () => {
    const { svc, calls } = trialService();
    const r = await svc.start('123456789012345678', { templateId: 't', ownerId: 'u', dmOptIn: false });
    expect(r.granted).toBe(true);
    expect(calls.inserted).toHaveLength(1);
    const [guildId, active, opts] = calls.setPremium[0] as [string, boolean, { provider: string; currentPeriodEnd: Date }];
    expect(guildId).toBe('123456789012345678');
    expect(active).toBe(true);
    expect(opts.provider).toBe('trial');
    const days = (opts.currentPeriodEnd.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThanOrEqual(30);
  });
  it('never on top of Premium the server already has', async () => {
    const { svc, calls } = trialService({ premium: true });
    expect((await svc.start('1', { templateId: null, ownerId: null, dmOptIn: false })).granted).toBe(false);
    expect(calls.setPremium).toHaveLength(0);
  });
  it('never twice on the same server', async () => {
    const { svc, calls } = trialService({ trial: { guildId: '1' } });
    expect((await svc.start('1', { templateId: null, ownerId: null, dmOptIn: false })).granted).toBe(false);
    expect(calls.setPremium).toHaveLength(0);
  });
});

describe('Discord Premium Apps', () => {
  const SKU = '1585090330292789279';
  function ent(over: Record<string, unknown> = {}) {
    return { id: 'e1', skuId: SKU, guildId: 'g1', deleted: false, isActive: () => true, endsAt: new Date(Date.now() + 30 * 86_400_000), ...over } as never;
  }
  function svc(row: unknown, sku: string | null = SKU) {
    const set: unknown[] = [];
    const s = new DiscordEntitlementsService(
      {} as never,
      { get: () => sku ?? undefined } as never,
      { setPremium: async (...a: unknown[]) => set.push(a) } as never,
      { findOne: async () => row } as never,
    );
    return { s, set };
  }
  it('does nothing until the SKU is configured', async () => {
    const { s, set } = svc(null, null);
    await s.onCreate([ent()] as never);
    expect(set).toHaveLength(0);
    expect(s.premiumButton()).toBeNull();
  });
  it('turns Premium on for a guild subscription, replacing the gift', async () => {
    const { s, set } = svc({ guildId: 'g1', active: true, provider: 'trial', currentPeriodEnd: new Date(Date.now() + 86_400_000) });
    await s.onCreate([ent()] as never);
    expect(set).toHaveLength(1);
    expect((set[0] as [string, boolean, { provider: string }])[2].provider).toBe('discord');
  });
  it('never overwrites a paid Stripe subscription', async () => {
    const { s, set } = svc({ guildId: 'g1', active: true, provider: 'stripe', currentPeriodEnd: new Date(Date.now() + 86_400_000) });
    await s.onCreate([ent()] as never);
    expect(set).toHaveLength(0);
  });
  it('turns it off only for its own entitlement', async () => {
    const mine = svc({ guildId: 'g1', active: true, provider: 'discord', externalId: 'e1' });
    await mine.s.onDelete([ent()] as never);
    expect(mine.set).toHaveLength(1);
    const other = svc({ guildId: 'g1', active: true, provider: 'stripe', externalId: 'sub_1' });
    await other.s.onDelete([ent()] as never);
    expect(other.set).toHaveLength(0);
  });
  it('ignores other SKUs and user entitlements', async () => {
    const { s, set } = svc(null);
    await s.onCreate([ent({ skuId: '1' })] as never);
    await s.onCreate([ent({ guildId: null })] as never);
    expect(set).toHaveLength(0);
  });
});
