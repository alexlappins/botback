import type { AutomodRule, AutomodRuleKey, LadderStep } from './entities/moderation.entities';

export const DEFAULT_REASONS = ['Spam', 'Toxicity', 'NSFW', 'Advertising', 'Off-topic', 'Raid'];

export const DEFAULT_LADDER: LadderStep[] = [
  { points: 3, action: 'timeout', minutes: 60 },
  { points: 6, action: 'timeout', minutes: 1440 },
  { points: 10, action: 'ban', minutes: 0 },
];

/** Word presets the dashboard can drop into the word filter (kept short, common slurs/scam words). */
export const WORD_PRESETS: Record<'en' | 'uk' | 'ru', string[]> = {
  en: ['free nitro', 'nitro giveaway', 'steam gift', 'onlyfans', 'nigger', 'faggot', 'retard'],
  uk: ['безкоштовний нітро', 'підар', 'хохол', 'москаль'],
  ru: ['бесплатный нитро', 'пидор', 'хохол', 'даун'],
};

const r = (on: boolean, action: AutomodRule['action'], severity: AutomodRule['severity'], opts: Record<string, unknown> = {}): AutomodRule => ({
  on,
  action,
  severity,
  opts,
});

/** All rules start OFF except the safest ones, so a new install never surprises a server. */
export const AUTOMOD_DEFAULTS: Record<AutomodRuleKey, AutomodRule> = {
  words: r(false, 'delete_warn', 'medium', { words: [] as string[], wildcard: true }),
  links: r(false, 'delete', 'light', { allow: ['youtube.com', 'youtu.be', 'twitch.tv', 'tiktok.com', 'kick.com', 'tenor.com', 'giphy.com'] }),
  invites: r(true, 'delete_warn', 'medium', { allowOwn: true }),
  spam: r(true, 'timeout_10m', 'medium', { count: 6, seconds: 5 }),
  dupes: r(false, 'delete', 'light', { count: 3, seconds: 30 }),
  mentions: r(true, 'timeout_1h', 'heavy', { max: 6 }),
  caps: r(false, 'delete', 'light', { percent: 70, minLength: 12 }),
  emoji: r(false, 'delete', 'light', { max: 12 }),
  zalgo: r(false, 'delete', 'light', {}),
  newacc: r(false, 'timeout_1h', 'light', { days: 3, blockLinks: true }),
};
