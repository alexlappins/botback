import { Injectable, UseInterceptors } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  ActionRowBuilder,
  type AutocompleteInteraction,
  type ButtonInteraction,
  ChannelType,
  type GuildMember,
  MessageFlags,
  ModalBuilder,
  type StringSelectMenuInteraction,
  type TextChannel,
  TextInputBuilder,
  TextInputStyle,
  type User,
} from 'discord.js';
import {
  AutocompleteInterceptor,
  BooleanOption,
  Button,
  ComponentParam,
  Context,
  createCommandGroupDecorator,
  Modal,
  ModalParam,
  On,
  Options,
  StringOption,
  StringSelect,
  Subcommand,
  UserOption,
} from 'necord';
import type { ButtonContext, ContextOf, ModalContext, SlashCommandContext, StringSelectContext } from 'necord';
import { Repository } from 'typeorm';

import { ModCase } from '../moderation/entities/moderation.entities';
import { ModerationService } from '../moderation/moderation.service';
import { PremiumService } from '../premium/premium.service';
import { UserXp } from '../leveling/entities/user-xp.entity';
import { ViewerLink } from '../twitch/entities/twitch-features.entities';
import { Ticket, TicketCategory } from './entities/ticket.entities';
import { TK, TicketsService } from './tickets.service';

const eph = { flags: MessageFlags.Ephemeral } as const;
const PREMIUM_LINE = '⭐ This is part of Level UP Premium. A server admin can turn it on at https://lvl-up.bot/premium';

/** /reply snippet suggestions from the dashboard. */
@Injectable()
export class SnippetAutocomplete extends AutocompleteInterceptor {
  constructor(private readonly tickets: TicketsService) {
    super();
  }
  async transformOptions(i: AutocompleteInteraction) {
    if (!i.guildId) return i.respond([]).catch(() => undefined);
    const s = await this.tickets.runtimeSettings(i.guildId);
    const q = String(i.options.getFocused() ?? '').toLowerCase();
    const list = s.snippets.filter((x) => !q || x.name.toLowerCase().includes(q) || x.text.toLowerCase().includes(q)).slice(0, 25);
    return i.respond(list.map((x) => ({ name: `${x.name} — ${x.text}`.slice(0, 100), value: x.name.slice(0, 100) }))).catch(() => undefined);
  }
}

class CloseDto {
  @StringOption({ name: 'reason', description: 'Why (the member sees it)', required: false, max_length: 400 })
  reason?: string;
}
class MemberDto {
  @UserOption({ name: 'member', description: 'Who', required: true })
  member: User;
}
class RenameDto {
  @StringOption({ name: 'name', description: 'New name', required: true, max_length: 90 })
  name: string;
}
class PriorityDto {
  @BooleanOption({ name: 'on', description: 'Mark as priority', required: true })
  on: boolean;
}
class ReplyDto {
  @StringOption({ name: 'snippet', description: 'Saved reply', required: true, autocomplete: true })
  snippet: string;
}

const TicketGroup = createCommandGroupDecorator({ name: 'ticket', description: 'Support tickets', dmPermission: false });

@TicketGroup()
@Injectable()
export class TicketsComponents {
  constructor(
    private readonly tickets: TicketsService,
    private readonly mod: ModerationService,
    @InjectRepository(UserXp) private readonly xpRepo: Repository<UserXp>,
    @InjectRepository(ViewerLink) private readonly linkRepo: Repository<ViewerLink>,
    @InjectRepository(ModCase) private readonly caseRepo: Repository<ModCase>,
    private readonly premium: PremiumService,
  ) {}

  // ── opening ──────────────────────────────────────────────

  @Button(`${TK}/open/:cat`)
  async onOpenButton(@Context() [i]: ButtonContext, @ComponentParam('cat') catId: string) {
    return this.startOpen(i, catId);
  }

  @StringSelect(`${TK}/pick`)
  async onPick(@Context() [i]: StringSelectContext) {
    const res = await this.startOpen(i, i.values[0]);
    // Reset the menu so the same topic can be picked again.
    await i.message.edit({ components: i.message.components }).catch(() => null);
    return res;
  }

  private async startOpen(i: ButtonInteraction | StringSelectMenuInteraction, catId: string) {
    if (!i.inCachedGuild()) return;
    const cat = await this.tickets.catRepo.findOne({ where: { id: catId, guildId: i.guildId } });
    if (!cat) return i.reply({ content: 'This topic no longer exists — ask an admin to update the panel.', ...eph });
    const s = await this.tickets.getSettings(i.guildId);
    const blocker = await this.tickets.openBlocker(i.member, cat, s);
    if (blocker) return i.reply({ content: blocker, ...eph });
    const qs = await this.tickets.planQuestions(i.guildId, cat);
    if (qs.length) {
      const modal = new ModalBuilder().setCustomId(`${TK}/form/${cat.id}`).setTitle(`${cat.name}`.slice(0, 45));
      qs.forEach((q, n) =>
        modal.addComponents(
          new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder()
              .setCustomId(`q${n}`)
              .setLabel(q.slice(0, 45))
              .setStyle(n === qs.length - 1 || q.length > 30 ? TextInputStyle.Paragraph : TextInputStyle.Short)
              .setMaxLength(1000)
              .setRequired(true),
          ),
        ),
      );
      return i.showModal(modal);
    }
    await i.deferReply(eph);
    const r = await this.tickets.open(i.member, cat, []);
    return i.editReply(r.ok ? `✅ Your ticket is ready: <#${r.ticket.channelId}>` : `❌ ${r.error}`);
  }

  @Modal(`${TK}/form/:cat`)
  async onForm(@Context() [i]: ModalContext, @ModalParam('cat') catId: string) {
    if (!i.inCachedGuild()) return;
    const cat = await this.tickets.catRepo.findOne({ where: { id: catId, guildId: i.guildId } });
    if (!cat) return i.reply({ content: 'This topic no longer exists.', ...eph });
    const qs = await this.tickets.planQuestions(i.guildId, cat);
    const answers = qs.map((q, n) => ({ q, a: (i.fields.getTextInputValue(`q${n}`) ?? '').slice(0, 1000) }));
    await i.deferReply(eph);
    const r = await this.tickets.open(i.member, cat, answers);
    return i.editReply(r.ok ? `✅ Your ticket is ready: <#${r.ticket.channelId}>` : `❌ ${r.error}`);
  }

  // ── buttons inside a ticket ──────────────────────────────

  private async load(i: ButtonInteraction, id: string, staffOnly: boolean): Promise<{ t: Ticket; member: GuildMember } | null> {
    if (!i.inCachedGuild()) return null;
    const t = await this.tickets.ticketRepo.findOne({ where: { id, guildId: i.guildId } });
    if (!t) {
      await i.reply({ content: 'Ticket not found.', ...eph });
      return null;
    }
    if (staffOnly && !(await this.tickets.isStaff(i.member, t.categoryId))) {
      await i.reply({ content: 'Only the team can do this.', ...eph });
      return null;
    }
    return { t, member: i.member };
  }

  private async refreshFirst(i: ButtonInteraction, t: Ticket) {
    const cat = t.categoryId ? await this.tickets.catRepo.findOne({ where: { id: t.categoryId } }) : null;
    const s = await this.tickets.getSettings(t.guildId);
    await i.message
      .edit({
        embeds: [this.tickets.welcomeEmbed(t, cat ?? { name: t.categoryName, emoji: t.categoryEmoji, welcome: '' })],
        components: this.tickets.ticketButtons(t, cat, s),
      })
      .catch(() => null);
  }

  @Button(`${TK}/claim/:id`)
  async onClaim(@Context() [i]: ButtonContext, @ComponentParam('id') id: string) {
    const x = await this.load(i, id, true);
    if (!x) return;
    const r = await this.tickets.claim(x.t, x.member);
    if (!r.ok) return i.reply({ content: r.error, ...eph });
    await i.deferUpdate();
    await this.refreshFirst(i, r.ticket);
    if (i.channel?.isTextBased() && 'send' in i.channel) await i.channel.send(`🙋 **${x.member.displayName}** took this ticket.`).catch(() => null);
  }

  @Button(`${TK}/who/:id`)
  async onWho(@Context() [i]: ButtonContext, @ComponentParam('id') id: string) {
    const x = await this.load(i, id, true);
    if (!x) return;
    await i.deferReply(eph);
    const t = x.t;
    const [member, user, xp, link, prev, cases, pts] = await Promise.all([
      i.guild!.members.fetch(t.userId).catch(() => null),
      i.client.users.fetch(t.userId).catch(() => null),
      this.xpRepo.findOne({ where: { serverId: t.guildId, discordId: t.userId } }).catch(() => null),
      this.linkRepo.findOne({ where: { discordUserId: t.userId } }).catch(() => null),
      this.tickets.previousTickets(t.guildId, t.userId, t.id),
      this.caseRepo.find({ where: { guildId: t.guildId, userId: t.userId }, order: { number: 'DESC' }, take: 3 }).catch(() => [] as ModCase[]),
      this.mod.points(t.guildId, t.userId).catch(() => null),
    ]);
    return i.editReply({
      embeds: [
        this.tickets.memberCardEmbed(t, {
          user: user ? { tag: user.tag, avatar: user.displayAvatarURL(), createdAt: user.createdAt } : null,
          joinedAt: member?.joinedAt ?? null,
          level: xp?.level ?? null,
          modPoints: pts,
          modCases: cases.map((c) => ({ number: c.number, action: c.action, reason: c.reason })),
          twitch: link?.twitchLogin ?? null,
          previous: prev,
        }),
      ],
    });
  }

  @Button(`${TK}/close/:id`)
  async onClose(@Context() [i]: ButtonContext, @ComponentParam('id') id: string) {
    const x = await this.load(i, id, false);
    if (!x) return;
    const isOwner = x.t.userId === i.user.id;
    if (!isOwner && !(await this.tickets.isStaff(x.member, x.t.categoryId))) return i.reply({ content: 'Only the team or the ticket owner can close it.', ...eph });
    if (x.t.status === 'closed') return i.reply({ content: 'Already closed.', ...eph });
    const modal = new ModalBuilder()
      .setCustomId(`${TK}/closeform/${id}`)
      .setTitle(`Close ticket #${x.t.number}`)
      .addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder().setCustomId('reason').setLabel('Reason (optional)').setStyle(TextInputStyle.Short).setMaxLength(400).setRequired(false),
        ),
      );
    return i.showModal(modal);
  }

  @Modal(`${TK}/closeform/:id`)
  async onCloseForm(@Context() [i]: ModalContext, @ModalParam('id') id: string) {
    if (!i.inCachedGuild()) return;
    const t = await this.tickets.ticketRepo.findOne({ where: { id, guildId: i.guildId } });
    if (!t) return i.reply({ content: 'Ticket not found.', ...eph });
    await i.deferReply(eph);
    const r = await this.tickets.close(i.guild, t, { id: i.user.id, tag: i.user.tag }, i.fields.getTextInputValue('reason') || null);
    return i.editReply(r.ok ? '🔒 Closed.' : `❌ ${r.error}`);
  }

  @Button(`${TK}/reopen/:id`)
  async onReopen(@Context() [i]: ButtonContext, @ComponentParam('id') id: string) {
    const x = await this.load(i, id, true);
    if (!x) return;
    await i.deferReply(eph);
    const r = await this.tickets.reopen(i.guild!, x.t, { id: i.user.id, tag: i.user.tag });
    return i.editReply(r.ok ? '🔓 Reopened.' : `❌ ${r.error}`);
  }

  @Button(`${TK}/delete/:id`)
  async onDelete(@Context() [i]: ButtonContext, @ComponentParam('id') id: string) {
    const x = await this.load(i, id, true);
    if (!x) return;
    if (x.t.status !== 'closed') return i.reply({ content: 'Close the ticket first.', ...eph });
    await i.reply({ content: '🗑️ Deleting…', ...eph });
    await this.tickets.deleteChannel(i.guild!, x.t);
  }

  @Button(`${TK}/approve/:id`)
  async onApprove(@Context() [i]: ButtonContext, @ComponentParam('id') id: string) {
    const x = await this.load(i, id, true);
    if (!x) return;
    await i.deferReply(eph);
    const r = await this.tickets.approve(i.guild!, x.t, x.member);
    return i.editReply(r.ok ? '✅ Approved.' : `❌ ${r.error}`);
  }

  @Button(`${TK}/deny/:id`)
  async onDeny(@Context() [i]: ButtonContext, @ComponentParam('id') id: string) {
    const x = await this.load(i, id, true);
    if (!x) return;
    return i.showModal(
      new ModalBuilder()
        .setCustomId(`${TK}/denyform/${id}`)
        .setTitle(`Deny application #${x.t.number}`)
        .addComponents(
          new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder().setCustomId('reason').setLabel('Reason (the member sees it)').setStyle(TextInputStyle.Paragraph).setMaxLength(400).setRequired(false),
          ),
        ),
    );
  }

  @Modal(`${TK}/denyform/:id`)
  async onDenyForm(@Context() [i]: ModalContext, @ModalParam('id') id: string) {
    if (!i.inCachedGuild()) return;
    const t = await this.tickets.ticketRepo.findOne({ where: { id, guildId: i.guildId } });
    if (!t) return i.reply({ content: 'Ticket not found.', ...eph });
    if (!(await this.tickets.isStaff(i.member, t.categoryId))) return i.reply({ content: 'Only the team can do this.', ...eph });
    await i.deferReply(eph);
    const r = await this.tickets.deny(i.guild, t, i.member, i.fields.getTextInputValue('reason') ?? '');
    return i.editReply(r.ok ? '⛔ Denied.' : `❌ ${r.error}`);
  }

  /** Rating from DMs (no guild context). */
  @Button(`${TK}/rate/:id/:n`)
  async onRate(@Context() [i]: ButtonContext, @ComponentParam('id') id: string, @ComponentParam('n') n: string) {
    const t = await this.tickets.ticketRepo.findOne({ where: { id } });
    if (!t || t.userId !== i.user.id) return i.reply({ content: 'This rating is not for you.', ...eph });
    const ok = await this.tickets.rate(t, Number(n));
    await i.update({ content: ok ? `${i.message.content}\n\nThanks for the ${'⭐'.repeat(Number(n))}!` : i.message.content, components: i.message.components.slice(1) }).catch(() => null);
  }

  // ── /ticket … ────────────────────────────────────────────

  private async here(i: SlashCommandContext[0], staffOnly = true): Promise<{ t: Ticket; member: GuildMember } | null> {
    if (!i.inCachedGuild()) return null;
    const t = await this.tickets.byChannel(i.channelId);
    if (!t) {
      await i.reply({ content: 'Use this inside a ticket.', ...eph });
      return null;
    }
    if (staffOnly && !(await this.tickets.isStaff(i.member, t.categoryId))) {
      await i.reply({ content: 'Only the team can do this.', ...eph });
      return null;
    }
    return { t, member: i.member };
  }

  @Subcommand({ name: 'close', description: 'Close this ticket' })
  async cClose(@Context() [i]: SlashCommandContext, @Options() d: CloseDto) {
    const x = await this.here(i, false);
    if (!x) return;
    if (x.t.userId !== i.user.id && !(await this.tickets.isStaff(x.member, x.t.categoryId))) return i.reply({ content: 'Only the team or the ticket owner can close it.', ...eph });
    await i.deferReply(eph);
    const r = await this.tickets.close(i.guild!, x.t, { id: i.user.id, tag: i.user.tag }, d.reason ?? null);
    return i.editReply(r.ok ? '🔒 Closed.' : `❌ ${r.error}`);
  }

  @Subcommand({ name: 'claim', description: 'Take this ticket' })
  async cClaim(@Context() [i]: SlashCommandContext) {
    const x = await this.here(i);
    if (!x) return;
    const r = await this.tickets.claim(x.t, x.member);
    return i.reply(r.ok ? { content: `🙋 **${x.member.displayName}** took this ticket.` } : { content: r.error, ...eph });
  }

  @Subcommand({ name: 'transfer', description: 'Hand this ticket to another team member' })
  async cTransfer(@Context() [i]: SlashCommandContext, @Options() d: MemberDto) {
    const x = await this.here(i);
    if (!x) return;
    const to = await i.guild!.members.fetch(d.member.id).catch(() => null);
    if (!to || !(await this.tickets.isStaff(to, x.t.categoryId))) return i.reply({ content: 'That member is not on the team for this topic.', ...eph });
    const r = await this.tickets.transfer(x.t, to);
    return i.reply(r.ok ? { content: `🔁 Ticket handed to <@${to.id}>.`, allowedMentions: { users: [to.id] } } : { content: r.error, ...eph });
  }

  @Subcommand({ name: 'add', description: 'Add a member to this ticket' })
  async cAdd(@Context() [i]: SlashCommandContext, @Options() d: MemberDto) {
    const x = await this.here(i);
    if (!x) return;
    const ch = i.channel;
    const ok = ch?.isThread()
      ? await ch.members.add(d.member.id).then(() => true).catch(() => false)
      : ch?.type === ChannelType.GuildText
        ? await (ch as TextChannel).permissionOverwrites
            .edit(d.member.id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true })
            .then(() => true)
            .catch(() => false)
        : false;
    return i.reply(ok ? { content: `➕ <@${d.member.id}> added.`, allowedMentions: { users: [d.member.id] } } : { content: 'Could not add them — check Level UP permissions.', ...eph });
  }

  @Subcommand({ name: 'remove', description: 'Remove a member from this ticket' })
  async cRemove(@Context() [i]: SlashCommandContext, @Options() d: MemberDto) {
    const x = await this.here(i);
    if (!x) return;
    if (d.member.id === x.t.userId) return i.reply({ content: 'Close the ticket instead of removing its owner.', ...eph });
    const ch = i.channel;
    if (ch?.isThread()) await ch.members.remove(d.member.id).catch(() => null);
    else if (ch?.type === ChannelType.GuildText) await (ch as TextChannel).permissionOverwrites.delete(d.member.id).catch(() => null);
    return i.reply({ content: `➖ ${d.member.username} removed.` });
  }

  @Subcommand({ name: 'rename', description: 'Rename this ticket' })
  async cRename(@Context() [i]: SlashCommandContext, @Options() d: RenameDto) {
    const x = await this.here(i);
    if (!x) return;
    const name = d.name.toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 90);
    const ok = await (i.channel as TextChannel | null)
      ?.setName(name)
      .then(() => true)
      .catch(() => false);
    return i.reply({ content: ok ? `✏️ Renamed to **${name}**.` : 'Could not rename (Discord allows 2 renames per 10 min).', ...eph });
  }

  @Subcommand({ name: 'priority', description: 'Mark this ticket as priority' })
  async cPriority(@Context() [i]: SlashCommandContext, @Options() d: PriorityDto) {
    const x = await this.here(i);
    if (!x) return;
    if (!(await this.premium.isPremium(x.t.guildId))) return i.reply({ content: PREMIUM_LINE, ...eph });
    await this.tickets.ticketRepo.update({ id: x.t.id }, { priority: d.on });
    return i.reply({ content: d.on ? '⭐ Marked as priority.' : 'Priority removed.', ...eph });
  }

  @UseInterceptors(SnippetAutocomplete)
  @Subcommand({ name: 'reply', description: 'Send a saved reply' })
  async cReply(@Context() [i]: SlashCommandContext, @Options() d: ReplyDto) {
    const x = await this.here(i);
    if (!x) return;
    const s = await this.tickets.runtimeSettings(x.t.guildId);
    if (!(await this.premium.isPremium(x.t.guildId))) return i.reply({ content: PREMIUM_LINE, ...eph });
    const sn = s.snippets.find((v) => v.name === d.snippet);
    if (!sn) return i.reply({ content: 'No saved reply with this name.', ...eph });
    await this.tickets.onTicketMessage({ channelId: i.channelId, author: i.user, system: false } as never);
    return i.reply({ content: sn.text.replaceAll('{user}', `<@${x.t.userId}>`).slice(0, 2000), allowedMentions: { users: [x.t.userId] } });
  }

  // ── tracking ─────────────────────────────────────────────

  @On('messageCreate')
  async onMessage(@Context() [m]: ContextOf<'messageCreate'>) {
    if (!m.inGuild() || !this.tickets.live.has(m.channelId)) return;
    await this.tickets.onTicketMessage(m).catch(() => null);
  }

  @On('channelDelete')
  async onChannelDelete(@Context() [ch]: ContextOf<'channelDelete'>) {
    await this.gone(ch.id);
  }

  @On('threadDelete')
  async onThreadDelete(@Context() [th]: ContextOf<'threadDelete'>) {
    await this.gone(th.id);
  }

  private async gone(channelId: string) {
    const t = await this.tickets.ticketRepo.findOne({ where: { channelId, deleted: false } }).catch(() => null);
    if (!t) return;
    this.tickets.live.delete(channelId);
    await this.tickets.ticketRepo.update({ id: t.id }, { deleted: true, ...(t.status === 'closed' ? {} : { status: 'closed' as const, closedAt: new Date(), closedBy: 'channel deleted' }) });
  }
}

export type { TicketCategory };
