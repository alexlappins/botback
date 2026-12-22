import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  type Message,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { Button, ComponentParam, Context, MessageCommand, Modal, ModalParam, TargetMessage } from 'necord';
import type { ButtonContext, MessageCommandContext, ModalContext } from 'necord';
import { Repository } from 'typeorm';

import { ModAppeal, ModReport } from './entities/moderation.entities';
import { MOD_PREFIX, ModerationService } from './moderation.service';

const eph = { flags: MessageFlags.Ephemeral } as const;

@Injectable()
export class ModerationComponents {
  private readonly logger = new Logger(ModerationComponents.name);
  /** reporterId → last report time (anti-spam). */
  private lastReport = new Map<string, number>();

  constructor(
    private readonly mod: ModerationService,
    private readonly client: Client,
    @InjectRepository(ModReport) private readonly reportRepo: Repository<ModReport>,
    @InjectRepository(ModAppeal) private readonly appealRepo: Repository<ModAppeal>,
  ) {}

  private async staffOnly(i: ButtonContext[0]) {
    if (!i.inCachedGuild()) return null;
    if (!(await this.mod.staffLevel(i.member))) {
      await i.reply({ content: 'Only moderators can do this.', ...eph });
      return null;
    }
    return i;
  }

  // ── mod log buttons ──────────────────────────────────────

  @Button(`${MOD_PREFIX}/undo/:n`)
  async onUndo(@Context() [i]: ButtonContext, @ComponentParam('n') n: string) {
    const ok = await this.staffOnly(i);
    if (!ok) return;
    const c = await this.mod.findCase(ok.guildId, Number(n));
    if (!c) return ok.reply({ content: 'Case not found.', ...eph });
    const res = await this.mod.undo(ok.guild, c, { id: ok.user.id, tag: ok.user.tag });
    return ok.reply({ content: res.ok ? `↩️ Case #${c.number} reverted.` : `❌ ${res.error}`, ...eph });
  }

  @Button(`${MOD_PREFIX}/extend/:n`)
  async onExtend(@Context() [i]: ButtonContext, @ComponentParam('n') n: string) {
    const ok = await this.staffOnly(i);
    if (!ok) return;
    const c = await this.mod.findCase(ok.guildId, Number(n));
    if (!c) return ok.reply({ content: 'Case not found.', ...eph });
    const user = await this.client.users.fetch(c.userId).catch(() => null);
    if (!user) return ok.reply({ content: 'User not found.', ...eph });
    const res = await this.mod.perform(ok.guild, 'timeout', user, { id: ok.user.id, tag: ok.user.tag }, {
      reason: `Extended case #${c.number}`,
      minutes: 1440,
      points: 0,
      source: 'button',
    });
    return ok.reply({ content: res.ok ? `⏱️ Timeout set to 1 day (case #${res.case!.number}).` : `❌ ${res.error}`, ...eph });
  }

  @Button(`${MOD_PREFIX}/dossier/:u`)
  async onDossier(@Context() [i]: ButtonContext, @ComponentParam('u') u: string) {
    const ok = await this.staffOnly(i);
    if (!ok) return;
    await ok.deferReply(eph);
    const d = await this.mod.dossier(ok.guild, u);
    return ok.editReply({ embeds: [this.mod.dossierEmbed(d, u)] });
  }

  // ── reports ──────────────────────────────────────────────

  @MessageCommand({ name: 'Report message', dmPermission: false })
  async onReport(@Context() [i]: MessageCommandContext, @TargetMessage() msg: Message) {
    if (!i.inCachedGuild()) return i.reply({ content: 'Server only.', ...eph });
    const s = await this.mod.getSettings(i.guildId);
    if (!s.enabled || !s.reportsEnabled || !s.reportsChannelId) {
      return i.reply({ content: 'Reports are not turned on in this server.', ...eph });
    }
    if (msg.author.bot) return i.reply({ content: "Bots' messages can't be reported.", ...eph });
    if (msg.author.id === i.user.id) return i.reply({ content: "You can't report yourself.", ...eph });
    const last = this.lastReport.get(i.user.id) ?? 0;
    if (Date.now() - last < 60_000) return i.reply({ content: 'Please wait a minute before the next report.', ...eph });
    this.lastReport.set(i.user.id, Date.now());

    const ch = i.guild.channels.cache.get(s.reportsChannelId);
    if (!ch?.isTextBased()) return i.reply({ content: 'The reports channel is missing — tell an admin.', ...eph });

    const report = await this.reportRepo.save(
      this.reportRepo.create({
        guildId: i.guildId,
        reporterId: i.user.id,
        reporterTag: i.user.tag,
        targetId: msg.author.id,
        targetTag: msg.author.tag,
        channelId: msg.channelId,
        messageId: msg.id,
        content: (msg.content || (msg.attachments.size ? '[attachment]' : '')).slice(0, 1000),
      }),
    );
    const card = await ch
      .send({
        content: s.reportsPingRoleId ? `<@&${s.reportsPingRoleId}>` : undefined,
        embeds: [this.reportEmbed(report, msg.url)],
        components: this.reportButtons(report.id),
        allowedMentions: { roles: s.reportsPingRoleId ? [s.reportsPingRoleId] : [] },
      })
      .catch(() => null);
    if (card) await this.reportRepo.update({ id: report.id }, { cardMessageId: card.id });
    return i.reply({ content: '🚩 Thanks — the team will look at it. The member is not told who reported.', ...eph });
  }

  private reportEmbed(r: ModReport, url?: string) {
    const status = { open: '🟠 Open', actioned: '✅ Actioned', dismissed: '⚪ Dismissed' }[r.status];
    return new EmbedBuilder()
      .setColor(r.status === 'open' ? 0xffb58a : r.status === 'actioned' ? 0x8ddac5 : 0x9aa0b4)
      .setAuthor({ name: '🚩 Message report' })
      .setDescription(
        `**Author:** <@${r.targetId}> (\`${r.targetTag}\`)\n**Channel:** <#${r.channelId}>${url ? ` · [jump](${url})` : ''}\n> ${r.content.replaceAll('\n', '\n> ') || '—'}`,
      )
      .addFields({ name: 'Status', value: `${status}${r.handledBy ? ` · ${r.handledBy}` : ''}` })
      .setFooter({ text: `Reported by ${r.reporterTag}` })
      .setTimestamp(r.createdAt);
  }

  private reportButtons(id: string, done = false) {
    if (done) return [];
    return [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`${MOD_PREFIX}/rp/warn/${id}`).setLabel('Delete + warn').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`${MOD_PREFIX}/rp/mute/${id}`).setLabel('Timeout 1h').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`${MOD_PREFIX}/rp/skip/${id}`).setLabel('Dismiss').setStyle(ButtonStyle.Secondary),
      ),
    ];
  }

  @Button(`${MOD_PREFIX}/rp/:act/:id`)
  async onReportAction(@Context() [i]: ButtonContext, @ComponentParam('act') act: string, @ComponentParam('id') id: string) {
    const ok = await this.staffOnly(i);
    if (!ok) return;
    const r = await this.reportRepo.findOne({ where: { id, guildId: ok.guildId } });
    if (!r) return ok.reply({ content: 'Report not found.', ...eph });
    if (r.status !== 'open') return ok.reply({ content: 'Already handled.', ...eph });
    await ok.deferUpdate();
    let note = '';
    if (act === 'warn' || act === 'mute') {
      const ch = ok.guild.channels.cache.get(r.channelId);
      if (ch?.isTextBased()) await ch.messages.delete(r.messageId).catch(() => null);
      const user = await this.client.users.fetch(r.targetId).catch(() => null);
      if (user) {
        const res = await this.mod.perform(ok.guild, act === 'warn' ? 'warn' : 'timeout', user, { id: ok.user.id, tag: ok.user.tag }, {
          reason: 'Reported message',
          minutes: act === 'mute' ? 60 : null,
          evidence: r.content,
          source: 'report',
        });
        note = res.ok ? `case #${res.case!.number}` : `❌ ${res.error}`;
      }
      r.status = 'actioned';
    } else {
      r.status = 'dismissed';
    }
    r.handledBy = `${ok.user.tag}${note ? ' · ' + note : ''}`;
    await this.reportRepo.save(r);
    await ok.message.edit({ embeds: [this.reportEmbed(r)], components: [] }).catch(() => null);
  }

  // ── appeals ──────────────────────────────────────────────

  @Button(`${MOD_PREFIX}/appeal/:g`)
  async onAppealButton(@Context() [i]: ButtonContext, @ComponentParam('g') g: string) {
    const s = await this.mod.getSettings(g);
    if (!s.appealsEnabled || !s.appealsChannelId) return i.reply({ content: 'Appeals are closed for this server.', ...eph });
    const open = await this.appealRepo.findOne({ where: { guildId: g, userId: i.user.id, status: 'open' } });
    if (open) return i.reply({ content: 'Your appeal is already with the team.', ...eph });
    const cases = await this.mod.userCases(g, i.user.id);
    const ban = cases.find((c) => c.action === 'ban' && !c.resolved);
    if (ban && Date.now() - ban.createdAt.getTime() < s.appealDelayHours * 3_600_000) {
      const at = Math.floor((ban.createdAt.getTime() + s.appealDelayHours * 3_600_000) / 1000);
      return i.reply({ content: `You can appeal <t:${at}:R>.`, ...eph });
    }
    const modal = new ModalBuilder()
      .setCustomId(`${MOD_PREFIX}/appealform/${g}`)
      .setTitle('Ban appeal')
      .addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId('text')
            .setLabel('Why should the ban be lifted?')
            .setStyle(TextInputStyle.Paragraph)
            .setMinLength(20)
            .setMaxLength(1500)
            .setRequired(true),
        ),
      );
    return i.showModal(modal);
  }

  @Modal(`${MOD_PREFIX}/appealform/:g`)
  async onAppealForm(@Context() [i]: ModalContext, @ModalParam('g') g: string) {
    const s = await this.mod.getSettings(g);
    const guild = this.client.guilds.cache.get(g);
    const ch = guild && s.appealsChannelId ? guild.channels.cache.get(s.appealsChannelId) : null;
    if (!guild || !ch?.isTextBased()) return i.reply({ content: 'Appeals are closed for this server.', ...eph });
    const text = i.fields.getTextInputValue('text').slice(0, 1500);
    const cases = await this.mod.userCases(g, i.user.id);
    const ban = cases.find((c) => c.action === 'ban' && !c.resolved);
    const a = await this.appealRepo.save(
      this.appealRepo.create({ guildId: g, userId: i.user.id, userTag: i.user.tag, caseNumber: ban?.number ?? null, text }),
    );
    await ch
      .send({
        embeds: [this.appealEmbed(a, ban?.reason)],
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder().setCustomId(`${MOD_PREFIX}/ap/yes/${a.id}`).setLabel('Accept & unban').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(`${MOD_PREFIX}/ap/no/${a.id}`).setLabel('Deny').setStyle(ButtonStyle.Secondary),
          ),
        ],
        allowedMentions: { parse: [] },
      })
      .catch(() => null);
    return i.reply({ content: '✋ Your appeal was sent. You will get a DM with the answer.', ...eph });
  }

  private appealEmbed(a: ModAppeal, banReason?: string) {
    const status = { open: '🟠 Waiting', accepted: '✅ Accepted', denied: '⛔ Denied' }[a.status];
    return new EmbedBuilder()
      .setColor(a.status === 'open' ? 0xb4a6ff : a.status === 'accepted' ? 0x8ddac5 : 0xff6b8b)
      .setAuthor({ name: `✋ Appeal · ${a.userTag}` })
      .setDescription(`> ${a.text.replaceAll('\n', '\n> ')}`)
      .addFields(
        { name: 'Ban', value: a.caseNumber ? `case #${a.caseNumber} — ${banReason ?? ''}`.slice(0, 1000) : 'no case on record', inline: false },
        { name: 'Status', value: `${status}${a.handledBy ? ` · ${a.handledBy}` : ''}` },
      )
      .setFooter({ text: `User ID ${a.userId}` })
      .setTimestamp(a.createdAt);
  }

  @Button(`${MOD_PREFIX}/ap/:act/:id`)
  async onAppealAction(@Context() [i]: ButtonContext, @ComponentParam('act') act: string, @ComponentParam('id') id: string) {
    if (!i.inCachedGuild()) return;
    if ((await this.mod.staffLevel(i.member)) !== 'admin') return i.reply({ content: 'Only admins decide appeals.', ...eph });
    const a = await this.appealRepo.findOne({ where: { id, guildId: i.guildId } });
    if (!a || a.status !== 'open') return i.reply({ content: 'Already decided.', ...eph });
    await i.deferUpdate();
    const user = await this.client.users.fetch(a.userId).catch(() => null);
    if (act === 'yes') {
      if (user) await this.mod.perform(i.guild, 'unban', user, { id: i.user.id, tag: i.user.tag }, { reason: 'Appeal accepted', source: 'appeal' });
      a.status = 'accepted';
    } else {
      a.status = 'denied';
    }
    a.handledBy = i.user.tag;
    await this.appealRepo.save(a);
    await user
      ?.send(a.status === 'accepted' ? `✅ Your appeal on **${i.guild.name}** was accepted — you can join again.` : `⛔ Your appeal on **${i.guild.name}** was denied.`)
      .catch(() => null);
    await i.message.edit({ embeds: [this.appealEmbed(a)], components: [] }).catch(() => null);
  }
}

