import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, Client, EmbedBuilder, PermissionFlagsBits, type Guild } from 'discord.js';
import { Context, On, type ContextOf } from 'necord';
import { DataSource, LessThan, Repository } from 'typeorm';
import { DELIVERY_KINDS, deliveryEvents, type DeliveryFailure, type DeliveryKind } from '../common/delivery-events';
import { trialDate, trialLang } from '../premium/trial/trial-texts';
import { NOTICE } from './notice-texts';
import { DeliveryIssue, GuildNotice } from './notices.entities';
import { helloChannel, staffChannel } from './owner-channel';

const DAY = 86_400_000;
/** Give the template installer and Discord's cache a moment before saying hello. */
const HELLO_DELAY_MS = 4_000;
const HELLO_AGAIN_MS = 30 * DAY;
const DELIVERY_AGAIN_MS = 7 * DAY;
const PAYMENT_AGAIN_MS = 6 * DAY;

/** Paths of the dashboard page where the channel of each feature is set. */
export const KIND_PATH: Record<DeliveryKind, string> = {
  levels: '/leveling',
  welcome: '/welcome',
  goodbye: '/welcome',
  twitch: '/twitch',
  youtube: '/youtube',
  kick: '/kick',
  scheduled: '/server-messages',
  birthdays: '/birthdays',
  recap: '/recap',
};

/**
 * The few things the bot says about itself: one hello after it is added, a
 * warning when it can't post somewhere, a failed Premium payment. Always in a
 * channel of that server, never a DM and never a mention (Developer Policy §5).
 * Warnings go only to channels hidden from members; otherwise they are shown
 * in the dashboard alone.
 */
@Injectable()
export class GuildNoticesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GuildNoticesService.name);
  private readonly frontend: string;
  private readonly onFailed = (f: DeliveryFailure) => void this.failed(f).catch((e: Error) => this.logger.warn(`delivery issue: ${e.message}`));

  constructor(
    private readonly client: Client,
    config: ConfigService,
    @InjectDataSource() private readonly db: DataSource,
    @InjectRepository(DeliveryIssue) private readonly issues: Repository<DeliveryIssue>,
    @InjectRepository(GuildNotice) private readonly sent: Repository<GuildNotice>,
  ) {
    this.frontend = config.get<string>('FRONTEND_URL', 'https://lvl-up.bot').replace(/\/$/, '');
  }

  onModuleInit(): void {
    deliveryEvents.on('failed', this.onFailed);
  }
  onModuleDestroy(): void {
    deliveryEvents.off('failed', this.onFailed);
  }

  private link(label: string, path: string, guildId: string): ButtonBuilder {
    return new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(label).setURL(`${this.frontend}${path}?guild=${guildId}`);
  }

  /** True once per `again`: the row is taken before sending, so two events can't both send. */
  private async take(guildId: string, kind: string, again: number): Promise<boolean> {
    const rows = await this.db.query(
      `INSERT INTO guild_notices (guild_id, kind, sent_at) VALUES ($1, $2, now())
       ON CONFLICT (guild_id, kind) DO UPDATE SET sent_at = now() WHERE guild_notices.sent_at < $3
       RETURNING guild_id`,
      [guildId, kind, new Date(Date.now() - again)],
    );
    return rows.length > 0;
  }

  // ── hello ────────────────────────────────────────────────

  @On('guildCreate')
  async onAdded(@Context() [guild]: ContextOf<'guildCreate'>): Promise<void> {
    await new Promise((r) => setTimeout(r, HELLO_DELAY_MS));
    await this.hello(guild).catch((e: Error) => this.logger.warn(`hello in ${guild.id}: ${e.message}`));
  }

  async hello(guild: Guild): Promise<boolean> {
    if (!this.client.guilds.cache.has(guild.id)) return false; // blocked or already removed
    // A bought server gets its own #start-here instead.
    const buying = await this.db.query(
      `SELECT 1 FROM pending_installs WHERE guild_id = $1 OR (discord_user_id = $2 AND status IN ('waiting_server', 'deploying') AND created_at > now() - interval '1 day') LIMIT 1`,
      [guild.id, guild.ownerId],
    );
    if (buying.length) return false;
    const channel = helloChannel(guild);
    if (!channel || !(await this.take(guild.id, 'hello', HELLO_AGAIN_MS))) return false;
    await channel.send(this.helloMessage(guild));
    return true;
  }

  helloMessage(guild: Pick<Guild, 'id' | 'preferredLocale'>) {
    const tx = NOTICE[trialLang(guild.preferredLocale)].hello;
    const embed = new EmbedBuilder()
      .setColor(0xffda78)
      .setTitle(tx.title)
      .setDescription([tx.intro, '', ...tx.steps.map(([e, b, x]) => `${e} **${b}** — ${x}`), '', tx.outro].join('\n'))
      .setFooter({ text: tx.footer });
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      this.link(tx.b.welcome, '/welcome', guild.id).setEmoji('🎫'),
      this.link(tx.b.stream, '/twitch', guild.id).setEmoji('🔴'),
      this.link(tx.b.guard, '/security', guild.id).setEmoji('🛡️'),
      this.link(tx.b.panel, '/dashboard', guild.id),
      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(tx.b.help).setURL(`${this.frontend}/docs/first-setup`),
    );
    return { embeds: [embed], components: [row], allowedMentions: { parse: [] as never[] } };
  }

  // ── can't post ───────────────────────────────────────────

  private async failed(f: DeliveryFailure): Promise<void> {
    await this.db.query(
      `INSERT INTO delivery_issues (guild_id, kind, channel_id, count, last_at) VALUES ($1, $2, $3, 1, now())
       ON CONFLICT (guild_id, kind, channel_id) DO UPDATE SET count = delivery_issues.count + 1, last_at = now()`,
      [f.guildId, f.kind, f.channelId],
    );
  }

  /** Issues that are still true right now; fixed ones are forgotten. */
  async openIssues(guildId: string): Promise<(DeliveryIssue & { channelName: string; path: string })[]> {
    const guild = this.client.guilds.cache.get(guildId);
    const me = guild?.members.me;
    if (!guild || !me) return [];
    const out: (DeliveryIssue & { channelName: string; path: string })[] = [];
    for (const i of await this.issues.find({ where: { guildId }, order: { lastAt: 'DESC' } })) {
      const ch = guild.channels.cache.get(i.channelId);
      const p = ch && 'permissionsFor' in ch ? ch.permissionsFor(me) : null;
      if (!ch || p?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
        await this.issues.delete({ guildId, kind: i.kind, channelId: i.channelId });
        continue;
      }
      if (!(DELIVERY_KINDS as readonly string[]).includes(i.kind)) continue;
      out.push({ ...i, channelName: ch.name, path: KIND_PATH[i.kind as DeliveryKind] });
    }
    return out;
  }

  private async staff(guild: Guild) {
    const rows = await this.db.query(`SELECT log_channel_id FROM mod_settings WHERE guild_id = $1`, [guild.id]).catch(() => []);
    return staffChannel(guild, (rows as { log_channel_id: string | null }[])[0]?.log_channel_id);
  }

  @Cron('35 * * * *', { name: 'notices.delivery' })
  async tellAboutIssues(): Promise<void> {
    if (!this.client.isReady()) return;
    try {
      await this.issues.delete({ lastAt: LessThan(new Date(Date.now() - 30 * DAY)) });
      const ids = await this.db.query(`SELECT DISTINCT guild_id AS id FROM delivery_issues WHERE count >= 2`);
      for (const { id } of ids as { id: string }[]) {
        const guild = this.client.guilds.cache.get(id);
        if (!guild?.available) continue;
        const open = (await this.openIssues(id)).filter((i) => i.count >= 2);
        const channel = open.length ? await this.staff(guild) : null;
        if (!channel || !(await this.take(id, 'delivery', DELIVERY_AGAIN_MS))) continue;
        const tx = NOTICE[trialLang(guild.preferredLocale)].issue;
        const embed = new EmbedBuilder()
          .setColor(0xffb870)
          .setTitle(tx.title)
          .setDescription([tx.intro, '', ...open.slice(0, 10).map((i) => `• **${tx.what[i.kind as DeliveryKind]}** → <#${i.channelId}>`), '', tx.fix].join('\n'))
          .setFooter({ text: 'Level UP' });
        const row = new ActionRowBuilder<ButtonBuilder>().addComponents(this.link(tx.button, open[0].path, id));
        await channel.send({ embeds: [embed], components: [row], allowedMentions: { parse: [] } }).catch((e: Error) => this.logger.warn(`notice in ${id}: ${e.message}`));
      }
    } catch (e) {
      this.logger.warn(`Delivery notices failed: ${(e as Error).message}`);
    }
  }

  // ── payment ──────────────────────────────────────────────

  @Cron('50 * * * *', { name: 'notices.payment' })
  async tellAboutPayments(): Promise<void> {
    if (!this.client.isReady()) return;
    try {
      const rows = (await this.db.query(
        `SELECT guild_id, current_period_end FROM guild_subscriptions
          WHERE provider = 'stripe' AND active AND payment_failed_at IS NOT NULL AND current_period_end > now()`,
      )) as { guild_id: string; current_period_end: Date }[];
      for (const r of rows) {
        const guild = this.client.guilds.cache.get(r.guild_id);
        const channel = guild?.available ? await this.staff(guild) : null;
        if (!guild || !channel || !(await this.take(guild.id, 'payment', PAYMENT_AGAIN_MS))) continue;
        const lang = trialLang(guild.preferredLocale);
        const tx = NOTICE[lang].pay;
        const embed = new EmbedBuilder().setColor(0xffb870).setTitle(tx.title).setDescription(tx.text(trialDate(new Date(r.current_period_end), lang))).setFooter({ text: 'Level UP' });
        const row = new ActionRowBuilder<ButtonBuilder>().addComponents(this.link(tx.button, '/pricing', guild.id));
        await channel.send({ embeds: [embed], components: [row], allowedMentions: { parse: [] } }).catch((e: Error) => this.logger.warn(`payment notice in ${guild.id}: ${e.message}`));
      }
    } catch (e) {
      this.logger.warn(`Payment notices failed: ${(e as Error).message}`);
    }
  }
}
