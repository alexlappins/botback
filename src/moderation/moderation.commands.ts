import { Injectable, UseInterceptors } from '@nestjs/common';
import { ChannelType, MessageFlags, PermissionFlagsBits, type GuildTextBasedChannel, type TextChannel, type User } from 'discord.js';
import { Context, IntegerOption, Options, SlashCommand, StringOption, UserOption } from 'necord';
import type { SlashCommandContext } from 'necord';

import type { ModAction, Severity } from './entities/moderation.entities';
import { ModerationService, actionLabel, fmtMinutes } from './moderation.service';
import { parseDuration } from './moderation.util';
import { ReasonAutocomplete } from './reason.autocomplete';

const SEVERITY = [
  { name: 'Light', value: 'light' },
  { name: 'Medium', value: 'medium' },
  { name: 'Heavy', value: 'heavy' },
];

class TargetReasonDto {
  @UserOption({ name: 'member', description: 'Who', required: true })
  member: User;
  @StringOption({ name: 'reason', description: 'Why (members see this in DMs)', required: false, max_length: 400, autocomplete: true })
  reason?: string;
  @StringOption({ name: 'severity', description: 'How many points it adds', required: false, choices: SEVERITY })
  severity?: string;
}

class TimeoutDto {
  @UserOption({ name: 'member', description: 'Who', required: true })
  member: User;
  @StringOption({ name: 'duration', description: 'e.g. 10m, 1h, 1d, 1w (max 28d)', required: true, max_length: 10 })
  duration: string;
  @StringOption({ name: 'reason', description: 'Why (members see this in DMs)', required: false, max_length: 400, autocomplete: true })
  reason?: string;
  @StringOption({ name: 'severity', description: 'How many points it adds', required: false, choices: SEVERITY })
  severity?: string;
}

class BanDto {
  @UserOption({ name: 'member', description: 'Who (works for people who already left)', required: true })
  member: User;
  @StringOption({ name: 'reason', description: 'Why', required: false, max_length: 400, autocomplete: true })
  reason?: string;
  @StringOption({ name: 'duration', description: 'Temporary ban, e.g. 1d, 1w. Empty = permanent', required: false, max_length: 10 })
  duration?: string;
  @IntegerOption({
    name: 'delete_messages',
    description: 'Delete their recent messages',
    required: false,
    choices: [
      { name: "Don't delete", value: 0 },
      { name: 'Last hour', value: 3600 },
      { name: 'Last 24 hours', value: 86400 },
      { name: 'Last 7 days', value: 604800 },
    ],
  })
  deleteMessages?: number;
}

class UserIdDto {
  @StringOption({ name: 'user_id', description: 'User ID of the banned person', required: true, max_length: 22 })
  userId: string;
  @StringOption({ name: 'reason', description: 'Why', required: false, max_length: 400 })
  reason?: string;
}

class MemberDto {
  @UserOption({ name: 'member', description: 'Who', required: true })
  member: User;
}

class NoteDto {
  @UserOption({ name: 'member', description: 'Who', required: true })
  member: User;
  @StringOption({ name: 'text', description: 'Private note for the team', required: true, max_length: 400 })
  text: string;
}

class ClearDto {
  @IntegerOption({ name: 'amount', description: 'How many messages (1–100)', required: true, min_value: 1, max_value: 100 })
  amount: number;
  @UserOption({ name: 'member', description: 'Only messages from this member', required: false })
  member?: User;
}

class SlowmodeDto {
  @StringOption({ name: 'delay', description: 'e.g. 5s, 30s, 1m, 0 = off', required: true, max_length: 6 })
  delay: string;
}

class LockDto {
  @StringOption({ name: 'reason', description: 'Shown in the channel', required: false, max_length: 200 })
  reason?: string;
}

class CaseDto {
  @IntegerOption({ name: 'number', description: 'Case number', required: true, min_value: 1 })
  number: number;
  @StringOption({ name: 'reason', description: 'New reason (staff only)', required: false, max_length: 400 })
  reason?: string;
}

const MOD = PermissionFlagsBits.ModerateMembers;
const eph = { flags: MessageFlags.Ephemeral } as const;

@Injectable()
export class ModerationCommands {
  constructor(private readonly mod: ModerationService) {}

  private async gate(interaction: SlashCommandContext[0], need: 'mod' | 'admin' = 'mod') {
    if (!interaction.inCachedGuild()) {
      await interaction.reply({ content: 'Server only.', ...eph });
      return null;
    }
    const lvl = await this.mod.staffLevel(interaction.member);
    if (!lvl || (need === 'admin' && lvl !== 'admin')) {
      await interaction.reply({ content: need === 'admin' ? 'Only admins can do this.' : 'Only moderators can do this.', ...eph });
      return null;
    }
    return interaction;
  }

  private async run(
    i: SlashCommandContext[0],
    action: ModAction,
    user: User,
    opts: { reason?: string; minutes?: number | null; severity?: string; deleteSeconds?: number },
    need: 'mod' | 'admin' = 'mod',
  ) {
    const ok = await this.gate(i, need);
    if (!ok) return;
    await ok.deferReply(eph);
    const res = await this.mod.perform(ok.guild, action, user, { id: ok.user.id, tag: ok.user.tag }, {
      reason: opts.reason,
      minutes: opts.minutes ?? null,
      severity: (opts.severity as Severity) ?? undefined,
      deleteSeconds: opts.deleteSeconds,
    });
    if (!res.ok || !res.case) return ok.editReply(`❌ ${res.error ?? 'Something went wrong.'}`);
    const c = res.case;
    const lines = [`✅ Case **#${c.number}** · ${actionLabel(action)}${c.minutes ? ' ' + fmtMinutes(c.minutes) : ''} · ${user.tag}`];
    if (c.points) lines.push(`+${c.points} pts`);
    if (res.ladder) lines.push(`⚖️ Auto: **${actionLabel(res.ladder.action)}**${res.ladder.minutes ? ' ' + fmtMinutes(res.ladder.minutes) : ''} (case #${res.ladder.number})`);
    return ok.editReply(lines.join(' · '));
  }

  @UseInterceptors(ReasonAutocomplete)
  @SlashCommand({ name: 'warn', description: 'Warn a member', defaultMemberPermissions: MOD, dmPermission: false })
  onWarn(@Context() [i]: SlashCommandContext, @Options() d: TargetReasonDto) {
    return this.run(i, 'warn', d.member, d);
  }

  @UseInterceptors(ReasonAutocomplete)
  @SlashCommand({ name: 'timeout', description: 'Mute a member for a while', defaultMemberPermissions: MOD, dmPermission: false })
  async onTimeout(@Context() [i]: SlashCommandContext, @Options() d: TimeoutDto) {
    const minutes = parseDuration(d.duration);
    if (!minutes || minutes > 40320) return i.reply({ content: 'Duration: use 10m, 1h, 1d … up to 28d.', ...eph });
    return this.run(i, 'timeout', d.member, { ...d, minutes });
  }

  @SlashCommand({ name: 'untimeout', description: 'Remove a timeout', defaultMemberPermissions: MOD, dmPermission: false })
  onUntimeout(@Context() [i]: SlashCommandContext, @Options() d: MemberDto) {
    return this.run(i, 'untimeout', d.member, {});
  }

  @UseInterceptors(ReasonAutocomplete)
  @SlashCommand({ name: 'kick', description: 'Kick a member', defaultMemberPermissions: PermissionFlagsBits.KickMembers, dmPermission: false })
  onKick(@Context() [i]: SlashCommandContext, @Options() d: TargetReasonDto) {
    return this.run(i, 'kick', d.member, d);
  }

  @UseInterceptors(ReasonAutocomplete)
  @SlashCommand({ name: 'ban', description: 'Ban a member (optionally for a while)', defaultMemberPermissions: PermissionFlagsBits.BanMembers, dmPermission: false })
  async onBan(@Context() [i]: SlashCommandContext, @Options() d: BanDto) {
    const minutes = d.duration ? parseDuration(d.duration) : null;
    if (d.duration && !minutes) return i.reply({ content: 'Duration: use 1h, 1d, 1w … or leave it empty for a permanent ban.', ...eph });
    return this.run(i, 'ban', d.member, { reason: d.reason, minutes, deleteSeconds: d.deleteMessages ?? 0 });
  }

  @UseInterceptors(ReasonAutocomplete)
  @SlashCommand({ name: 'softban', description: 'Ban and unban at once to wipe their last day of messages', defaultMemberPermissions: PermissionFlagsBits.BanMembers, dmPermission: false })
  onSoftban(@Context() [i]: SlashCommandContext, @Options() d: TargetReasonDto) {
    return this.run(i, 'softban', d.member, { ...d, deleteSeconds: 86400 });
  }

  @SlashCommand({ name: 'unban', description: 'Lift a ban', defaultMemberPermissions: PermissionFlagsBits.BanMembers, dmPermission: false })
  async onUnban(@Context() [i]: SlashCommandContext, @Options() d: UserIdDto) {
    const id = d.userId.replace(/\D/g, '');
    const user = await i.client.users.fetch(id).catch(() => null);
    if (!user) return i.reply({ content: 'No user with this ID.', ...eph });
    return this.run(i, 'unban', user, { reason: d.reason });
  }

  @SlashCommand({ name: 'note', description: 'Add a private note to a member (no points, no DM)', defaultMemberPermissions: MOD, dmPermission: false })
  onNote(@Context() [i]: SlashCommandContext, @Options() d: NoteDto) {
    return this.run(i, 'note', d.member, { reason: d.text });
  }

  @SlashCommand({ name: 'modinfo', description: "A member's moderation dossier", defaultMemberPermissions: MOD, dmPermission: false })
  async onModinfo(@Context() [i]: SlashCommandContext, @Options() d: MemberDto) {
    const ok = await this.gate(i);
    if (!ok) return;
    await ok.deferReply(eph);
    const dossier = await this.mod.dossier(ok.guild, d.member.id);
    return ok.editReply({ embeds: [this.mod.dossierEmbed(dossier, d.member.id)] });
  }

  @SlashCommand({ name: 'case', description: 'Show a case, or change its reason', defaultMemberPermissions: MOD, dmPermission: false })
  async onCase(@Context() [i]: SlashCommandContext, @Options() d: CaseDto) {
    const ok = await this.gate(i);
    if (!ok) return;
    const c = await this.mod.findCase(ok.guildId, d.number);
    if (!c) return ok.reply({ content: `Case #${d.number} not found.`, ...eph });
    if (d.reason) await this.mod.setReason(c, d.reason, ok.guild);
    return ok.reply({ embeds: [this.mod.caseEmbed(c)], components: this.mod.caseButtons(c), ...eph });
  }

  @SlashCommand({ name: 'cases', description: "A member's cases", defaultMemberPermissions: MOD, dmPermission: false })
  async onCases(@Context() [i]: SlashCommandContext, @Options() d: MemberDto) {
    return this.onModinfo([i], d);
  }

  @SlashCommand({ name: 'clear', description: 'Delete recent messages in this channel', defaultMemberPermissions: PermissionFlagsBits.ManageMessages, dmPermission: false })
  async onClear(@Context() [i]: SlashCommandContext, @Options() d: ClearDto) {
    const ok = await this.gate(i);
    if (!ok) return;
    const ch = ok.channel as GuildTextBasedChannel | null;
    if (!ch || !('bulkDelete' in ch)) return ok.reply({ content: 'Use it in a text channel.', ...eph });
    await ok.deferReply(eph);
    const fetched = await ch.messages.fetch({ limit: 100 }).catch(() => null);
    if (!fetched) return ok.editReply('I cannot read this channel.');
    const pick = [...fetched.values()].filter((m) => !d.member || m.author.id === d.member.id).slice(0, d.amount);
    const done = await ch.bulkDelete(pick, true).catch(() => null);
    if (!done) return ok.editReply('I need the Manage Messages permission here.');
    const skipped = pick.length - done.size;
    return ok.editReply(`🧹 Deleted ${done.size} message(s).${skipped > 0 ? ` ${skipped} were older than 14 days — Discord does not allow bulk-deleting those.` : ''}`);
  }

  @SlashCommand({ name: 'slowmode', description: 'Set slowmode in this channel', defaultMemberPermissions: PermissionFlagsBits.ManageChannels, dmPermission: false })
  async onSlowmode(@Context() [i]: SlashCommandContext, @Options() d: SlowmodeDto) {
    const ok = await this.gate(i);
    if (!ok) return;
    const m = d.delay.trim().toLowerCase().match(/^(\d{1,5})\s*(s|m|h)?$/);
    if (!m) return ok.reply({ content: 'Use 5s, 30s, 1m, 2h or 0.', ...eph });
    const sec = Number(m[1]) * (m[2] === 'm' ? 60 : m[2] === 'h' ? 3600 : 1);
    if (sec > 21600) return ok.reply({ content: 'The maximum is 6h.', ...eph });
    const ch = ok.channel;
    if (!ch || ch.type !== ChannelType.GuildText) return ok.reply({ content: 'Use it in a text channel.', ...eph });
    const res = await (ch as TextChannel).setRateLimitPerUser(sec, `${ok.user.tag}: /slowmode`).catch(() => null);
    if (!res) return ok.reply({ content: 'I need the Manage Channels permission here.', ...eph });
    return ok.reply({ content: sec ? `🐢 Slowmode: ${d.delay}` : '🐢 Slowmode off', ...eph });
  }

  @SlashCommand({ name: 'lock', description: 'Stop @everyone from writing in this channel', defaultMemberPermissions: PermissionFlagsBits.ManageChannels, dmPermission: false })
  async onLock(@Context() [i]: SlashCommandContext, @Options() d: LockDto) {
    return this.lock(i, true, d.reason);
  }

  @SlashCommand({ name: 'unlock', description: 'Let @everyone write in this channel again', defaultMemberPermissions: PermissionFlagsBits.ManageChannels, dmPermission: false })
  async onUnlock(@Context() [i]: SlashCommandContext) {
    return this.lock(i, false);
  }

  private async lock(i: SlashCommandContext[0], on: boolean, reason?: string) {
    const ok = await this.gate(i);
    if (!ok) return;
    const ch = ok.channel;
    if (!ch || ch.type !== ChannelType.GuildText) return ok.reply({ content: 'Use it in a text channel.', ...eph });
    // Only touches the @everyone SendMessages bit; everything else stays as it was.
    const res = await (ch as TextChannel).permissionOverwrites
      .edit(ok.guild.roles.everyone, { SendMessages: on ? false : null }, { reason: `${ok.user.tag}: /${on ? 'lock' : 'unlock'}` })
      .catch(() => null);
    if (!res) return ok.reply({ content: 'I need the Manage Channels / Manage Roles permission here.', ...eph });
    await ok.reply({ content: on ? `🔒 Channel locked.${reason ? ' ' + reason : ''}` : '🔓 Channel unlocked.' });
  }
}
