import { EventEmitter } from 'node:events';
import { DiscordAPIError } from 'discord.js';

/** What the bot could not post. */
export const DELIVERY_KINDS = ['levels', 'welcome', 'goodbye', 'twitch', 'youtube', 'kick', 'scheduled', 'birthdays', 'recap'] as const;
export type DeliveryKind = (typeof DELIVERY_KINDS)[number];

export interface DeliveryFailure {
  guildId: string;
  kind: DeliveryKind;
  channelId: string;
}

/** Listened to by GuildNoticesService. An emitter, so the senders need no new dependency. */
export const deliveryEvents = new EventEmitter();

/** Report a failed post. Only "no permission / no access" counts: the owner can fix exactly that. */
export function reportDelivery(guildId: string, kind: DeliveryKind, channelId: string | null | undefined, error: unknown): void {
  if (!channelId || !(error instanceof DiscordAPIError) || (error.code !== 50013 && error.code !== 50001)) return;
  deliveryEvents.emit('failed', { guildId, kind, channelId } satisfies DeliveryFailure);
}
