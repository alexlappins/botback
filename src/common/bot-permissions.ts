import { PermissionFlagsBits, type Guild } from 'discord.js';

/**
 * Permissions the bot needs on a server.
 *
 * Servers that added the bot from the Discord App Directory before 22.12.2026 got a
 * smaller set (no Manage Server / Manage Expressions / Manage Threads). Those owners
 * see a banner in the dashboard with a one-click "update permissions" link, and a
 * template install stops before it changes anything instead of failing half-way.
 */
export const BOT_PERMISSIONS = {
  ManageGuild: PermissionFlagsBits.ManageGuild,
  ManageRoles: PermissionFlagsBits.ManageRoles,
  ManageChannels: PermissionFlagsBits.ManageChannels,
  ManageGuildExpressions: PermissionFlagsBits.ManageGuildExpressions,
  ManageWebhooks: PermissionFlagsBits.ManageWebhooks,
  ManageThreads: PermissionFlagsBits.ManageThreads,
  CreatePrivateThreads: PermissionFlagsBits.CreatePrivateThreads,
  ManageMessages: PermissionFlagsBits.ManageMessages,
  ViewChannel: PermissionFlagsBits.ViewChannel,
  SendMessages: PermissionFlagsBits.SendMessages,
  EmbedLinks: PermissionFlagsBits.EmbedLinks,
  AttachFiles: PermissionFlagsBits.AttachFiles,
  ReadMessageHistory: PermissionFlagsBits.ReadMessageHistory,
  AddReactions: PermissionFlagsBits.AddReactions,
  ModerateMembers: PermissionFlagsBits.ModerateMembers,
  KickMembers: PermissionFlagsBits.KickMembers,
  BanMembers: PermissionFlagsBits.BanMembers,
} as const;

export type BotPermissionName = keyof typeof BOT_PERMISSIONS;

/** The subset a template install cannot do without (roles, channels, emojis, server settings, messages). */
export const INSTALL_PERMISSIONS: BotPermissionName[] = [
  'ManageGuild',
  'ManageRoles',
  'ManageChannels',
  'ManageGuildExpressions',
  'ManageMessages',
  'ViewChannel',
  'SendMessages',
  'EmbedLinks',
  'AttachFiles',
  'ReadMessageHistory',
  'AddReactions',
];

/** Error text prefix the install page recognises to show the "update permissions" button. */
export const MISSING_PERMISSIONS_PREFIX = 'missing_permissions:';

/** Missing permissions of the bot on this server (empty with Administrator). */
export function missingBotPermissions(
  guild: Guild,
  names: BotPermissionName[] = Object.keys(
    BOT_PERMISSIONS,
  ) as BotPermissionName[],
): BotPermissionName[] {
  const me = guild.members.me;
  if (!me) return [...names];
  if (me.permissions.has(PermissionFlagsBits.Administrator)) return [];
  return names.filter((n) => !me.permissions.has(BOT_PERMISSIONS[n], false));
}

/** Re-authorize link for one server. The bot stays on the server; Discord only updates its role. */
export function botReauthUrl(clientId: string, guildId: string): string {
  const qs = new URLSearchParams({
    client_id: clientId,
    scope: 'bot applications.commands',
    permissions: '8',
    guild_id: guildId,
    disable_guild_select: 'true',
  });
  return `https://discord.com/oauth2/authorize?${qs.toString()}`;
}
