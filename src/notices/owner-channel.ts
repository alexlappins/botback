import { ChannelType, PermissionFlagsBits, type Guild, type TextChannel } from 'discord.js';
import { START_HERE_CHANNEL } from '../server-templates/start-here.service';

const NEED = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks];

function writable(guild: Guild, c: unknown): c is TextChannel {
  const ch = c as TextChannel | null | undefined;
  const me = guild.members.me;
  return !!ch && ch.type === ChannelType.GuildText && !!me && !!ch.permissionsFor(me)?.has(NEED);
}

const hidden = (guild: Guild, c: TextChannel) => !c.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel);

/** A channel only the team sees: #start-here, the moderation log, Discord's own mod channel, else a hidden staff channel. */
export function staffChannel(guild: Guild, modLogId?: string | null): TextChannel | null {
  const all = [...guild.channels.cache.values()].filter((c): c is TextChannel => writable(guild, c)).sort((a, b) => a.rawPosition - b.rawPosition);
  const start = all.find((c) => c.name === START_HERE_CHANNEL && hidden(guild, c));
  if (start) return start;
  const log = all.find((c) => c.id === modLogId && hidden(guild, c));
  if (log) return log;
  const updates = all.find((c) => c.id === guild.publicUpdatesChannelId && hidden(guild, c));
  if (updates) return updates;
  return all.find((c) => hidden(guild, c) && /mod|admin|staff|team|bot|модер|адмін|админ|персонал/i.test(c.name)) ?? null;
}

/** Where the one hello message goes: small new servers — the system channel, bigger ones — the team's channel first. */
export function helloChannel(guild: Guild): TextChannel | null {
  const staff = staffChannel(guild);
  if (staff && guild.memberCount > 10) return staff;
  if (writable(guild, guild.systemChannel)) return guild.systemChannel;
  if (staff) return staff;
  const open = [...guild.channels.cache.values()]
    .filter((c): c is TextChannel => writable(guild, c) && !hidden(guild, c) && !/rule|правил|announc|оголош|объявл/i.test(c.name))
    .sort((a, b) => a.rawPosition - b.rawPosition);
  return open.find((c) => /general|chat|чат|загальн|общ/i.test(c.name)) ?? open[0] ?? null;
}
