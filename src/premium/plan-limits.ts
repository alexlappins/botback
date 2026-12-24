/**
 * Free vs Premium limits — one table for the whole bot (Free/Premium split
 * approved by Mike 22.12.2026). Change numbers here, never at call sites.
 *
 * Rule for every limit: data above the free limit is never deleted. A free
 * server keeps what it already has; only adding more is blocked, and runtime
 * features that are paused on free resume the moment Premium returns.
 */
export interface PlanLimits {
  /** Level role rewards that actually fire. */
  roleRewards: number;
  /** Active server goals. */
  goals: number;
  /** Tracked Twitch channels that notify. */
  twitchChannels: number;
  /** Connected TikTok accounts that post. */
  tiktokAccounts: number;
  /** YouTube channels that post. */
  youtubeChannels: number;
  /** Kick streamers that are announced. */
  kickChannels: number;
  /** Ticket topics (categories) per server. */
  ticketTopics: number;
  /** Questions in a ticket topic's form. */
  ticketQuestions: number;
  /** Giveaways running at the same time. */
  giveawaysActive: number;
  /** Polls running at the same time. */
  pollsActive: number;
  /** Custom commands (prefix + slash together). */
  customCommands: number;
  /** Custom slash commands (Discord caps a guild at 100). */
  customSlash: number;
  /** Autoresponses. */
  autoresponses: number;
}

export const FREE_LIMITS: PlanLimits = {
  roleRewards: 3,
  goals: 1,
  twitchChannels: 3,
  tiktokAccounts: 6,
  youtubeChannels: 12,
  kickChannels: 15,
  ticketTopics: 3,
  ticketQuestions: 3,
  giveawaysActive: 2,
  pollsActive: 2,
  customCommands: 10,
  customSlash: 10,
  autoresponses: 10,
};

export const PREMIUM_LIMITS: PlanLimits = {
  roleRewards: 50,
  goals: 5,
  twitchChannels: 25,
  tiktokAccounts: 25,
  youtubeChannels: 50,
  kickChannels: 50,
  ticketTopics: 25,
  ticketQuestions: 5,
  giveawaysActive: 1000, // no practical cap on Premium
  pollsActive: 1000,
  customCommands: 250,
  customSlash: 100,
  autoresponses: 100,
};

export function limitsFor(premium: boolean): PlanLimits {
  return premium ? PREMIUM_LIMITS : FREE_LIMITS;
}

/**
 * Error body for "this needs Premium" / "free limit reached". The dashboard
 * already understands `reason: 'premium_required'` (opens the Premium sheet).
 */
export function premiumRequired(message: string, extra: Record<string, unknown> = {}) {
  return { message, reason: 'premium_required', ...extra };
}
