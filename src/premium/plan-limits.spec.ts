import { GiveawaysService } from '../giveaways/giveaways.service';
import { GoalsEngine } from '../goals/goals-engine.service';
import { premiumInModules } from '../server-templates/template-modules';
import { FREE_LIMITS, PREMIUM_LIMITS, limitsFor, premiumRequired } from './plan-limits';

describe('plan limits', () => {
  it('free numbers match the approved split', () => {
    expect(FREE_LIMITS).toMatchObject({
      roleRewards: 3,
      goals: 1,
      twitchChannels: 3,
      ticketTopics: 3,
      ticketQuestions: 3,
      giveawaysActive: 2,
      customCommands: 10,
      autoresponses: 10,
    });
    expect(limitsFor(false)).toBe(FREE_LIMITS);
    expect(limitsFor(true)).toBe(PREMIUM_LIMITS);
  });

  it('every premium limit is at least the free one', () => {
    for (const k of Object.keys(FREE_LIMITS) as (keyof typeof FREE_LIMITS)[]) {
      expect(PREMIUM_LIMITS[k]).toBeGreaterThanOrEqual(FREE_LIMITS[k]);
    }
  });

  it('premium_required body is what the dashboard expects', () => {
    expect(premiumRequired('x', { limit: 3 })).toEqual({ message: 'x', reason: 'premium_required', limit: 3 });
  });
});

describe('free goal input', () => {
  it('drops reward, board and milestone fields, keeps the rest', () => {
    const out = GoalsEngine.stripPremiumInput({ name: 'Road to 100', target: 100, rewardMultiplier: 2, rewardDays: 3, xpGift: 50, boardEnabled: true, announceMilestones: true, topRoleId: '1', closerRoleId: '2', rewardNote: 'n', topCount: 3 });
    expect(out).toEqual({ name: 'Road to 100', target: 100 });
  });
});

describe('giveaway premium parts', () => {
  const base = { req: { watchMin: 0 }, bonus: [], levelBonus: false, claim: false, codes: [], endWithStream: false } as never;
  it('a plain manual giveaway is free', () => {
    expect(GiveawaysService.premiumParts(base)).toEqual([]);
  });
  it('lists every premium option', () => {
    const d = { req: { watchMin: 30 }, bonus: [{ roleId: '1', entries: 1 }], levelBonus: false, claim: true, codes: ['A'], endWithStream: true } as never;
    expect(GiveawaysService.premiumParts(d)).toHaveLength(5);
  });
});

describe('templates stay free-only', () => {
  it('a free template has no warnings', () => {
    expect(
      premiumInModules({
        tickets: { enabled: true, panelChannelName: 'help', logChannelName: '', panelTitle: '', panelText: '', panelColor: '#000000', panelStyle: 'buttons', mode: 'thread', staffRoleNames: [], categories: [{ emoji: '🎫', name: 'Help', description: '', welcome: '', questions: ['a', 'b', 'c'] }], autoClose: false },
        giveaways: { enabled: true, logChannelName: '', managerRoleNames: [], channelName: '', pingRoleName: '', streamTemplate: false, streamPrize: '' },
        goal: { enabled: true, type: 'members', name: 'First 100', target: 100, channelName: '', rewardMultiplier: 1, rewardDays: 0 },
      } as never),
    ).toEqual([]);
  });
  it('flags auto-close, stream giveaway, 4 questions and goal rewards', () => {
    const w = premiumInModules({
      tickets: { enabled: true, categories: [{ name: 'Help', questions: ['a', 'b', 'c', 'd'] }], autoClose: true },
      giveaways: { enabled: true, streamTemplate: true },
      goal: { enabled: true, rewardMultiplier: 2, rewardDays: 3 },
    } as never);
    expect(w).toHaveLength(4);
  });
});
