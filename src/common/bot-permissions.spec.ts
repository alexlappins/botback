import {
  PermissionFlagsBits,
  PermissionsBitField,
  type Guild,
} from 'discord.js';
import {
  BOT_PERMISSIONS,
  INSTALL_PERMISSIONS,
  botReauthUrl,
  missingBotPermissions,
} from './bot-permissions';

const guildWith = (bits: bigint | null) =>
  ({
    members: {
      me: bits === null ? null : { permissions: new PermissionsBitField(bits) },
    },
  }) as unknown as Guild;

describe('bot permissions', () => {
  it('Administrator means nothing is missing', () => {
    expect(
      missingBotPermissions(guildWith(PermissionFlagsBits.Administrator)),
    ).toEqual([]);
  });

  it('old App Directory set misses Manage Server, Expressions and Threads', () => {
    const old =
      PermissionFlagsBits.AddReactions |
      PermissionFlagsBits.AttachFiles |
      PermissionFlagsBits.BanMembers |
      PermissionFlagsBits.EmbedLinks |
      PermissionFlagsBits.KickMembers |
      PermissionFlagsBits.ManageChannels |
      PermissionFlagsBits.ManageMessages |
      PermissionFlagsBits.ManageRoles |
      PermissionFlagsBits.ManageWebhooks |
      PermissionFlagsBits.ModerateMembers |
      PermissionFlagsBits.ReadMessageHistory |
      PermissionFlagsBits.SendMessages |
      PermissionFlagsBits.SendMessagesInThreads |
      PermissionFlagsBits.ViewChannel |
      PermissionFlagsBits.CreatePrivateThreads;
    expect(missingBotPermissions(guildWith(old))).toEqual([
      'ManageGuild',
      'ManageGuildExpressions',
      'ManageThreads',
    ]);
    expect(missingBotPermissions(guildWith(old), INSTALL_PERMISSIONS)).toEqual([
      'ManageGuild',
      'ManageGuildExpressions',
    ]);
  });

  it('every permission given explicitly is enough', () => {
    const all = Object.values(BOT_PERMISSIONS).reduce((a, b) => a | b, 0n);
    expect(missingBotPermissions(guildWith(all))).toEqual([]);
  });

  it('unknown bot member reports everything missing', () => {
    expect(missingBotPermissions(guildWith(null), INSTALL_PERMISSIONS)).toEqual(
      INSTALL_PERMISSIONS,
    );
  });

  it('reauth link targets one server with Administrator', () => {
    const u = new URL(botReauthUrl('123', '456'));
    expect(u.searchParams.get('guild_id')).toBe('456');
    expect(u.searchParams.get('permissions')).toBe('8');
    expect(u.searchParams.get('disable_guild_select')).toBe('true');
    expect(u.searchParams.get('scope')).toBe('bot applications.commands');
  });
});
