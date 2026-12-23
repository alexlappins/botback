import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  type Guild,
  type TextChannel,
} from 'discord.js';
import { DataSource, IsNull, LessThanOrEqual, Repository } from 'typeorm';

import { START_HERE_CHANNEL } from '../../server-templates/start-here.service';
import { DiscordEntitlementsService } from '../discord-entitlements.service';
import { GuildSubscription } from '../entities/guild-subscription.entity';
import { PremiumPayment } from '../entities/premium-payment.entity';
import { PremiumService } from '../premium.service';
import { PremiumTrial } from './premium-trial.entity';
import { TRIAL_TEXT, type TrialLang, type TrialStats, trialDate, trialLang } from './trial-texts';

export const TRIAL_DAYS = 30;
const WARN_BEFORE_MS = 3 * 86_400_000;

/**
 * 30 days of Premium with every store template (Mike, 22.12.2026).
 *
 * - Given once per guild, never on top of a running Premium, never charges.
 * - Three messages, each once: right after install, 3 days before the end,
 *   on the end day. They go to #start-here (only owner/admins see it), else
 *   the moderation log channel. A DM goes to the installer ONLY if they ticked
 *   "Remind me in DMs" on the install page (Discord Developer Policy §5–6).
 * - Messages 2 and 3 are skipped when the server already bought Premium.
 */
@Injectable()
export class PremiumTrialService {
  private readonly logger = new Logger(PremiumTrialService.name);
  private running = false;

  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly config: ConfigService,
    private readonly premium: PremiumService,
    @InjectRepository(PremiumTrial) private readonly trialRepo: Repository<PremiumTrial>,
    @InjectRepository(GuildSubscription) private readonly subRepo: Repository<GuildSubscription>,
    @InjectRepository(PremiumPayment) private readonly paymentRepo: Repository<PremiumPayment>,
    @InjectDataSource() private readonly ds: DataSource,
    private readonly entitlements: DiscordEntitlementsService,
  ) {}

  private get frontend(): string {
    return this.config.get<string>('FRONTEND_URL', 'https://lvl-up.bot').replace(/\/$/, '');
  }

  find(guildId: string): Promise<PremiumTrial | null> {
    return this.trialRepo.findOne({ where: { guildId } }).catch(() => null);
  }

  /** Days of gift left, or null when the guild is not on a running gift. */
  async daysLeft(guildId: string): Promise<number | null> {
    const sub = await this.subRepo.findOne({ where: { guildId } }).catch(() => null);
    if (!sub?.active || sub.provider !== 'trial' || !sub.currentPeriodEnd) return null;
    const ms = sub.currentPeriodEnd.getTime() - Date.now();
    return ms > 0 ? Math.ceil(ms / 86_400_000) : null;
  }

  /**
   * Give the gift after a template install. Best effort: never throws, never
   * touches a server that already has Premium of any kind.
   */
  async start(guildId: string, opts: { templateId: string | null; ownerId: string | null; dmOptIn: boolean }): Promise<{ granted: boolean; note: string }> {
    try {
      if (await this.find(guildId)) return { granted: false, note: 'This server already had the gift' };
      if (await this.premium.isPremium(guildId)) return { granted: false, note: 'Server already has Premium' };
      const now = new Date();
      const endsAt = new Date(now.getTime() + TRIAL_DAYS * 86_400_000);
      // Row first: a second parallel call fails on the primary key and stops here.
      await this.trialRepo.insert({
        guildId,
        templateId: opts.templateId,
        ownerId: opts.ownerId,
        dmOptIn: opts.dmOptIn,
        startedAt: now,
        endsAt,
        welcomeSentAt: null,
        warnSentAt: null,
        endSentAt: null,
      });
      await this.premium.setPremium(guildId, true, { plan: 'trial', provider: 'trial', currentPeriodEnd: endsAt });
      const guild = this.client.guilds.cache.get(guildId);
      await this.paymentRepo
        .save(this.paymentRepo.create({ guildId, guildName: guild?.name ?? null, provider: 'manual', amount: 0, periodEnd: endsAt, kind: 'grant', adminName: 'template-gift' }))
        .catch(() => null);
      await this.sendWelcome(guildId).catch((e: Error) => this.logger.warn(`Gift welcome for ${guildId}: ${e.message}`));
      return { granted: true, note: `Premium gift until ${endsAt.toISOString().slice(0, 10)}` };
    } catch (e) {
      this.logger.warn(`Gift for ${guildId} failed: ${(e as Error).message}`);
      return { granted: false, note: 'Gift failed' };
    }
  }

  /** "Remind me in DMs" changed on the install page. */
  async setDmOptIn(guildId: string, on: boolean): Promise<void> {
    await this.trialRepo.update({ guildId }, { dmOptIn: on }).catch(() => null);
  }

  // ── messages ─────────────────────────────────────────────

  private buttons(guildId: string, items: [string, string][]) {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      ...items.map(([label, path]) => new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(label).setURL(`${this.frontend}${path}${path.includes('?') ? '&' : '?'}guild=${guildId}`)),
    );
  }

  async sendWelcome(guildId: string): Promise<void> {
    const trial = await this.find(guildId);
    if (!trial || trial.welcomeSentAt) return;
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) return;
    const lang = trialLang(guild.preferredLocale);
    const tx = TRIAL_TEXT[lang];
    const date = trialDate(trial.endsAt, lang);
    const embed = new EmbedBuilder()
      .setColor(0xffda78)
      .setTitle(tx.welcomeTitle)
      .setDescription(
        [
          tx.welcomeIntro(date),
          '',
          ...tx.perks.map(([e, b, x]) => `${e} **${b}** ${x}`),
          '',
          `**${tx.nothingLost(date)}** ${tx.nothingLostText}`,
          '',
          `**${tx.keep}:** ${tx.price}`,
        ].join('\n'),
      )
      .setFooter({ text: tx.welcomeFooter(date) });
    const row = this.buttons(guildId, [
      [tx.btnKeep, '/pricing'],
      [tx.btnWhat, '/docs/free-premium'],
    ]);
    await this.deliver(guild, trial, { embeds: [embed], components: [row] });
    await this.trialRepo.update({ guildId }, { welcomeSentAt: new Date() });
  }

  private async sendWarn(guild: Guild, trial: PremiumTrial): Promise<void> {
    const lang = trialLang(guild.preferredLocale);
    const tx = TRIAL_TEXT[lang];
    const s = await this.stats(guild.id, trial.startedAt);
    const lines = [
      s.streamGiveaways > 0 ? tx.statGiveaways(s.streamGiveaways, s.giveawayEntrants) : null,
      s.watchViewers > 0 ? tx.statWatch(s.watchViewers) : null,
    ].filter((x): x is string => !!x);
    const embed = new EmbedBuilder()
      .setColor(0xffda78)
      .setTitle(tx.warnTitle(guild.name))
      .setDescription(lines.length ? [tx.warnIntro(s.days), ...lines, '', tx.warnOutro].join('\n') : tx.warnOnly(trialDate(trial.endsAt, lang)))
      .setFooter({ text: `Level UP · ${guild.name}`.slice(0, 2048) });
    const row = this.buttons(guild.id, [
      [tx.btnMonth, '/pricing?plan=month'],
      [tx.btnYear, '/pricing?plan=year'],
    ]);
    await this.deliver(guild, trial, { embeds: [embed], components: [row] });
  }

  private async sendEnd(guild: Guild, trial: PremiumTrial): Promise<void> {
    const tx = TRIAL_TEXT[trialLang(guild.preferredLocale) as TrialLang];
    const embed = new EmbedBuilder().setColor(0x8b8b9e).setTitle(tx.endTitle).setDescription(tx.endText(guild.name)).setFooter({ text: 'Level UP' });
    const row = this.buttons(guild.id, [[tx.btnBack, '/pricing']]);
    await this.deliver(guild, trial, { embeds: [embed], components: [row] });
  }

  /** #start-here, else the moderation log channel; plus a DM only with the owner's opt-in. */
  private async deliver(guild: Guild, trial: PremiumTrial, payload: { embeds: EmbedBuilder[]; components: ActionRowBuilder<ButtonBuilder>[] }): Promise<void> {
    let channel: TextChannel | null =
      (guild.channels.cache.find((c) => c.type === ChannelType.GuildText && c.name === START_HERE_CHANNEL) as TextChannel | undefined) ?? null;
    if (!channel) {
      const rows = await this.ds
        .query(`SELECT log_channel_id FROM mod_settings WHERE guild_id = $1`, [guild.id])
        .catch(() => [] as { log_channel_id: string | null }[]);
      const id = rows[0]?.log_channel_id;
      const c = id ? guild.channels.cache.get(id) : null;
      if (c?.type === ChannelType.GuildText) channel = c as TextChannel;
    }
    // Discord's own Subscribe button, once the Premium Apps SKU is live (own row: it can't share one with link buttons).
    const sub = this.entitlements.premiumButton();
    if (sub) payload = { ...payload, components: [...payload.components, new ActionRowBuilder<ButtonBuilder>().addComponents(sub)] };
    if (channel) await channel.send(payload).catch((e: Error) => this.logger.warn(`Gift message in ${guild.id}: ${e.message}`));
    if (trial.dmOptIn && trial.ownerId) {
      const user = await this.client.users.fetch(trial.ownerId).catch(() => null);
      await user?.send(payload).catch(() => null); // closed DMs are fine
    }
  }

  async stats(guildId: string, since: Date): Promise<TrialStats> {
    const days = Math.max(1, Math.round((Date.now() - since.getTime()) / 86_400_000));
    const [gw] = await this.ds
      .query(
        `SELECT COUNT(DISTINCT g.id)::int AS n, COUNT(e.*)::int AS people
           FROM giveaways g LEFT JOIN giveaway_entries e ON e.giveaway_id = g.id::text
          WHERE g.guild_id = $1 AND g.stream_sub_id IS NOT NULL AND g.created_at >= $2`,
        [guildId, since],
      )
      .catch(() => [{ n: 0, people: 0 }]);
    const [w] = await this.ds
      .query(`SELECT COUNT(DISTINCT discord_id)::int AS n FROM xp_events_log WHERE server_id = $1 AND event_type = 'watch' AND created_at >= $2`, [guildId, since])
      .catch(() => [{ n: 0 }]);
    return { days, streamGiveaways: Number(gw?.n ?? 0), giveawayEntrants: Number(gw?.people ?? 0), watchViewers: Number(w?.n ?? 0) };
  }

  /** Still on the gift (not bought, not replaced by a paid or manual plan)? */
  private async onGift(guildId: string): Promise<boolean> {
    const sub = await this.subRepo.findOne({ where: { guildId } }).catch(() => null);
    return !!sub && sub.provider === 'trial';
  }

  @Cron('17 */1 * * *', { name: 'premium.trial' })
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = Date.now();
      const warn = await this.trialRepo.find({ where: { warnSentAt: IsNull(), endSentAt: IsNull(), endsAt: LessThanOrEqual(new Date(now + WARN_BEFORE_MS)) }, take: 50 });
      for (const t of warn) {
        if (t.endsAt.getTime() <= now) continue; // the end message covers it
        const guild = this.client.guilds.cache.get(t.guildId);
        if (guild && (await this.onGift(t.guildId))) await this.sendWarn(guild, t).catch((e: Error) => this.logger.warn(`Gift warn ${t.guildId}: ${e.message}`));
        await this.trialRepo.update({ guildId: t.guildId }, { warnSentAt: new Date() });
      }
      const ended = await this.trialRepo.find({ where: { endSentAt: IsNull(), endsAt: LessThanOrEqual(new Date(now)) }, take: 50 });
      for (const t of ended) {
        const guild = this.client.guilds.cache.get(t.guildId);
        if (guild && (await this.onGift(t.guildId)) && !(await this.premium.isPremium(t.guildId))) {
          await this.sendEnd(guild, t).catch((e: Error) => this.logger.warn(`Gift end ${t.guildId}: ${e.message}`));
        }
        await this.trialRepo.update({ guildId: t.guildId }, { endSentAt: new Date(), warnSentAt: t.warnSentAt ?? new Date() });
      }
    } catch (e) {
      this.logger.warn(`Gift tick failed: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}
