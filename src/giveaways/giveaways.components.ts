import { Injectable } from '@nestjs/common';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, MessageFlags, type TextChannel, type User } from 'discord.js';
import { Button, ChannelOption, ComponentParam, Context, createCommandGroupDecorator, IntegerOption, Options, StringOption, Subcommand, UserOption } from 'necord';
import type { ButtonContext, SlashCommandContext } from 'necord';

import { DEFAULT_REQ, type GiveawayDraft } from './entities/giveaway.entities';
import { GW, GiveawaysService, fmtDuration } from './giveaways.service';

const eph = { flags: MessageFlags.Ephemeral } as const;

/** "10m" | "2h" | "3d" | "1w" → minutes (5 min … 60 days). */
export function parseGiveawayDuration(v: string): number | null {
  const m = String(v ?? '').trim().toLowerCase().match(/^(\d{1,4})\s*(m|min|h|d|w)$/);
  if (!m) return null;
  const n = Number(m[1]) * ({ m: 1, min: 1, h: 60, d: 1440, w: 10080 } as Record<string, number>)[m[2]];
  return n >= 5 && n <= 60 * 1440 ? n : null;
}

class StartDto {
  @StringOption({ name: 'prize', description: 'What you give away', required: true, max_length: 200 })
  prize: string;
  @StringOption({ name: 'duration', description: 'e.g. 30m, 2h, 3d, 1w', required: true, max_length: 8 })
  duration: string;
  @IntegerOption({ name: 'winners', description: 'How many winners (default 1)', required: false, min_value: 1, max_value: 20 })
  winners?: number;
  @ChannelOption({ name: 'channel', description: 'Where to post (default: here)', required: false, channel_types: [ChannelType.GuildText] })
  channel?: TextChannel;
}
class NumberDto {
  @IntegerOption({ name: 'number', description: 'Giveaway number (#)', required: true, min_value: 1 })
  number: number;
}
class RerollDto {
  @IntegerOption({ name: 'number', description: 'Giveaway number (#)', required: true, min_value: 1 })
  number: number;
  @UserOption({ name: 'member', description: 'Replace only this winner', required: false })
  member?: User;
}

const GiveawayGroup = createCommandGroupDecorator({ name: 'giveaway', description: 'Giveaways', dmPermission: false });

@GiveawayGroup()
@Injectable()
export class GiveawaysComponents {
  constructor(private readonly gw: GiveawaysService) {}

  // ── buttons ──────────────────────────────────────────────

  @Button(`${GW}/enter/:id`)
  async onEnter(@Context() [i]: ButtonContext, @ComponentParam('id') id: string) {
    if (!i.inCachedGuild()) return;
    const g = await this.gw.gwRepo.findOne({ where: { id, guildId: i.guildId } });
    if (!g) return i.reply({ content: 'This giveaway no longer exists.', ...eph });
    await i.deferReply(eph);
    const r = await this.gw.enter(i.member, g);
    return i.editReply({
      content: r.text,
      components: r.entered
        ? [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(`${GW}/leave/${g.id}`).setLabel('Leave giveaway').setStyle(ButtonStyle.Secondary))]
        : [],
      allowedMentions: { parse: [] },
    });
  }

  @Button(`${GW}/me/:id`)
  async onMe(@Context() [i]: ButtonContext, @ComponentParam('id') id: string) {
    const g = await this.gw.gwRepo.findOne({ where: { id } });
    if (!g) return i.reply({ content: 'This giveaway no longer exists.', ...eph });
    const [n, mine] = await Promise.all([this.gw.entryRepo.count({ where: { giveawayId: id } }), this.gw.entryRepo.findOne({ where: { giveawayId: id, userId: i.user.id } })]);
    return i.reply({ content: `👥 **${n}** ${n === 1 ? 'entrant' : 'entrants'}. ${mine ? `You're in with **${mine.tickets}** ${mine.tickets === 1 ? 'entry' : 'entries'}.` : "You haven't entered yet."}`, ...eph });
  }

  @Button(`${GW}/leave/:id`)
  async onLeave(@Context() [i]: ButtonContext, @ComponentParam('id') id: string) {
    const g = await this.gw.gwRepo.findOne({ where: { id } });
    if (!g) return i.update({ content: 'This giveaway no longer exists.', components: [] });
    const ok = await this.gw.leave(i.user.id, g);
    return i.update({ content: ok ? 'You left the giveaway.' : 'You were not in this giveaway (or it is over).', components: [] });
  }

  @Button(`${GW}/verify/:id`)
  async onVerify(@Context() [i]: ButtonContext, @ComponentParam('id') id: string) {
    const g = await this.gw.gwRepo.findOne({ where: { id } });
    if (!g) return i.reply({ content: 'This giveaway no longer exists.', ...eph });
    return i.reply({ content: await this.gw.verifyText(g, i.user.id), ...eph });
  }

  /** From the winner's DMs. */
  @Button(`${GW}/claim/:id`)
  async onClaim(@Context() [i]: ButtonContext, @ComponentParam('id') id: string) {
    const r = await this.gw.claim(i.user.id, id);
    if (!r.ok) return i.reply({ content: r.text, ...eph });
    return i.update({ content: `${i.message.content}\n\n${r.text}`, components: [] }).catch(() => i.reply({ content: r.text, ...eph }));
  }

  // ── /giveaway … ──────────────────────────────────────────

  private async manager(i: SlashCommandContext[0]) {
    if (!i.inCachedGuild()) return null;
    if (!(await this.gw.isManager(i.member))) {
      await i.reply({ content: 'Only admins and giveaway managers can do this.', ...eph });
      return null;
    }
    return i;
  }

  private async byNumber(i: SlashCommandContext[0], n: number) {
    const g = await this.gw.gwRepo.findOne({ where: { guildId: i.guildId!, number: n } });
    if (!g) await i.reply({ content: `Giveaway #${n} not found.`, ...eph });
    return g;
  }

  @Subcommand({ name: 'start', description: 'Start a quick giveaway (more options in the dashboard)' })
  async cStart(@Context() [i]: SlashCommandContext, @Options() d: StartDto) {
    const ok = await this.manager(i);
    if (!ok) return;
    const minutes = parseGiveawayDuration(d.duration);
    if (!minutes) return ok.reply({ content: 'Duration: use 30m, 2h, 3d or 1w (5 minutes to 60 days).', ...eph });
    const s = await this.gw.getSettings(ok.guildId);
    const draft: GiveawayDraft = {
      prize: d.prize,
      description: '',
      imageUrl: null,
      color: s.defaultColor,
      winnerCount: d.winners ?? 1,
      durationMin: minutes,
      channelId: d.channel?.id ?? ok.channelId,
      pingRoleId: null,
      req: { ...DEFAULT_REQ },
      bonus: [],
      levelBonus: false,
      claim: false,
      claimHours: 24,
      codes: [],
      endWithStream: false,
    };
    await ok.deferReply(eph);
    const r = await this.gw.create(ok.guild, draft, { id: ok.user.id, tag: ok.user.tag }, 'now');
    return ok.editReply(r.ok ? `🎉 Giveaway **#${r.giveaway.number}** started for ${fmtDuration(minutes)} in <#${r.giveaway.channelId}>.` : `❌ ${r.error}`);
  }

  @Subcommand({ name: 'end', description: 'End a giveaway now and draw winners' })
  async cEnd(@Context() [i]: SlashCommandContext, @Options() d: NumberDto) {
    const ok = await this.manager(i);
    if (!ok) return;
    const g = await this.byNumber(ok, d.number);
    if (!g) return;
    await ok.deferReply(eph);
    const r = await this.gw.end(ok.guild, g);
    return ok.editReply(r.ok ? `🏆 Giveaway #${g.number} ended.` : `❌ ${r.error}`);
  }

  @Subcommand({ name: 'reroll', description: 'Draw a new winner' })
  async cReroll(@Context() [i]: SlashCommandContext, @Options() d: RerollDto) {
    const ok = await this.manager(i);
    if (!ok) return;
    const g = await this.byNumber(ok, d.number);
    if (!g) return;
    await ok.deferReply(eph);
    const r = await this.gw.reroll(ok.guild, g, d.member?.id ?? null);
    return ok.editReply(r.ok ? `🔁 Rerolled giveaway #${g.number}.` : `❌ ${r.error}`);
  }

  @Subcommand({ name: 'cancel', description: 'Cancel a giveaway without winners' })
  async cCancel(@Context() [i]: SlashCommandContext, @Options() d: NumberDto) {
    const ok = await this.manager(i);
    if (!ok) return;
    const g = await this.byNumber(ok, d.number);
    if (!g) return;
    const r = await this.gw.cancel(ok.guild, g);
    return ok.reply({ content: r.ok ? `🛑 Giveaway #${g.number} cancelled.` : `❌ ${r.error}`, ...eph });
  }

  @Subcommand({ name: 'list', description: 'Running and scheduled giveaways' })
  async cList(@Context() [i]: SlashCommandContext) {
    if (!i.inCachedGuild()) return;
    const list = await this.gw.gwRepo.find({ where: [{ guildId: i.guildId, status: 'live' }, { guildId: i.guildId, status: 'scheduled' }], order: { number: 'DESC' }, take: 15 });
    if (!list.length) return i.reply({ content: 'No running giveaways.', ...eph });
    const lines = list.map((g) =>
      g.status === 'live'
        ? `**#${g.number}** ${g.prize} · ${g.endWithStream ? 'ends with the stream' : g.endsAt ? `ends <t:${Math.floor(g.endsAt.getTime() / 1000)}:R>` : ''}${g.messageId && g.channelId ? ` · [open](https://discord.com/channels/${g.guildId}/${g.channelId}/${g.messageId})` : ''}`
        : `**#${g.number}** ${g.prize} · starts <t:${Math.floor((g.startsAt?.getTime() ?? Date.now()) / 1000)}:R>`,
    );
    return i.reply({ content: lines.join('\n'), ...eph });
  }

  @Subcommand({ name: 'entries', description: 'Who entered a giveaway' })
  async cEntries(@Context() [i]: SlashCommandContext, @Options() d: NumberDto) {
    const ok = await this.manager(i);
    if (!ok) return;
    const g = await this.byNumber(ok, d.number);
    if (!g) return;
    const rows = await this.gw.entryRepo.find({ where: { giveawayId: g.id }, order: { tickets: 'DESC', createdAt: 'ASC' }, take: 40 });
    const total = await this.gw.entryRepo.count({ where: { giveawayId: g.id } });
    return ok.reply({
      content: `**#${g.number} ${g.prize}** — ${total} entrants\n${rows.map((r) => `<@${r.userId}> ×${r.tickets}`).join(' · ') || '—'}${total > rows.length ? ` … +${total - rows.length}` : ''}`.slice(0, 1900),
      allowedMentions: { parse: [] },
      ...eph,
    });
  }
}
