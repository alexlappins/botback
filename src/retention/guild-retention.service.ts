import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Cron } from '@nestjs/schedule';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { Client, DiscordAPIError } from 'discord.js';
import { Context, On, type ContextOf } from 'necord';
import { DataSource, IsNull, LessThan, Repository } from 'typeorm';
import { GuildStorageService } from '../common/storage/guild-storage.service';
import { LogSettingsService } from '../logs/log-settings.service';
import { TikTokService } from '../tiktok/tiktok.service';
import { EventAlertsService } from '../twitch/event-alerts.service';
import { TwitchSubscriptionManagerService } from '../twitch/twitch-subscription-manager.service';
import { DepartedGuild } from './departed-guild.entity';
import { CHILDREN, PURGE } from './retention.tables';

const DAY = 86_400_000;
/** The policy promises 30 days; two spare days cover a missed night. */
export const KEEP_DAYS = 28;
/** History of XP events; longer than the 90-day goals and giveaway checks need. */
export const XP_LOG_DAYS = 100;
/** At most this many servers a night: a mistake can't wipe everything at once. */
export const MAX_PER_NIGHT = 10;
/** Reading xp_events_log for ids is slow, and user_xp has the same servers. */
const SKIP_SCAN = new Set(['xp_events_log', 'emoji_usage']);

/**
 * Deletes a server's data after the bot has been off it for KEEP_DAYS.
 * The clock starts when the bot leaves, or on the first night this service
 * notices it is gone. A bot that comes back in time keeps everything.
 */
@Injectable()
export class GuildRetentionService {
  private readonly logger = new Logger(GuildRetentionService.name);

  constructor(
    @InjectRepository(DepartedGuild) private readonly departed: Repository<DepartedGuild>,
    @InjectDataSource() private readonly db: DataSource,
    private readonly client: Client,
    private readonly refs: ModuleRef,
  ) {}

  @On('guildDelete')
  async onLeave(@Context() [guild]: ContextOf<'guildDelete'>): Promise<void> {
    await this.mark(guild.id).catch((e: Error) => this.logger.warn(`departed ${guild.id}: ${e.message}`));
  }

  @On('guildCreate')
  async onJoin(@Context() [guild]: ContextOf<'guildCreate'>): Promise<void> {
    await this.departed.delete({ guildId: guild.id }).catch((e: Error) => this.logger.warn(`returned ${guild.id}: ${e.message}`));
  }

  @Cron('40 5 * * *', { name: 'retention.guilds' })
  async nightly(): Promise<void> {
    if (!this.client.isReady() || !this.client.guilds.cache.size) return;
    try {
      await this.scan();
      await this.purgeDue();
    } catch (e) {
      this.logger.error(`Guild retention failed: ${(e as Error).message}`);
    }
  }

  /**
   * The XP log is only history: totals live in user_xp. Goals and giveaways read
   * at most 90 days back, except a goal still running since earlier, so rows
   * of such servers stay from the day the goal began.
   */
  @Cron('10 6 * * *', { name: 'retention.xp-log' })
  async trimXpLog(): Promise<number> {
    let total = 0;
    try {
      for (let i = 0; i < 100; i++) {
        const r = (await this.db.query(
          `DELETE FROM xp_events_log WHERE id IN (
             SELECT e.id FROM xp_events_log e
              WHERE e.created_at < now() - make_interval(days => $1)
                AND e.event_type IN ('chat', 'voice', 'watch')
                AND NOT EXISTS (SELECT 1 FROM goals g WHERE g.guild_id = e.server_id AND g.status = 'active' AND g.created_at <= e.created_at)
              LIMIT 5000)`,
          [XP_LOG_DAYS],
        )) as [unknown[], number];
        total += r[1] ?? 0;
        if ((r[1] ?? 0) < 5000) break;
        await new Promise((ok) => setTimeout(ok, 200));
      }
      if (total) this.logger.log(`XP log: deleted ${total} rows older than ${XP_LOG_DAYS} days`);
    } catch (e) {
      this.logger.error(`XP log cleanup failed: ${(e as Error).message}`);
    }
    return total;
  }

  private async mark(guildId: string): Promise<void> {
    await this.departed.createQueryBuilder().insert().values({ guildId, leftAt: new Date(), purgedAt: null }).orIgnore().execute();
  }

  /** Notice servers that left while the bot was off, and forget those that are back. */
  async scan(): Promise<void> {
    for (const d of await this.departed.find()) {
      if (this.client.guilds.cache.has(d.guildId)) await this.departed.delete({ guildId: d.guildId });
    }
    const sql = Object.entries(PURGE)
      .filter(([t]) => !SKIP_SCAN.has(t))
      .map(([t, c]) => `SELECT ${c}::text AS id FROM ${t}`)
      .join(' UNION ');
    const known = new Set((await this.departed.find({ where: { purgedAt: IsNull() } })).map((d) => d.guildId));
    for (const { id } of (await this.db.query(sql)) as { id: string | null }[]) {
      if (!id || !/^\d{17,20}$/.test(id) || known.has(id) || this.client.guilds.cache.has(id)) continue;
      // A purged server that has rows again starts a new 28 days.
      await this.departed.delete({ guildId: id });
      await this.mark(id);
    }
  }

  async purgeDue(): Promise<number> {
    const due = await this.departed.find({
      where: { purgedAt: IsNull(), leftAt: LessThan(new Date(Date.now() - KEEP_DAYS * DAY)) },
      order: { leftAt: 'ASC' },
    });
    let done = 0;
    for (const d of due) {
      if (done >= MAX_PER_NIGHT) break;
      try {
        if (!(await this.reallyGone(d.guildId)) || (await this.stillPaid(d.guildId))) continue;
        const rows = await this.purge(d.guildId);
        await this.departed.update({ guildId: d.guildId }, { purgedAt: new Date() });
        done++;
        this.logger.log(`Deleted data of departed server ${d.guildId}: ${rows} rows`);
      } catch (e) {
        this.logger.error(`Delete data of ${d.guildId} failed, will retry: ${(e as Error).message}`);
      }
    }
    return done;
  }

  /** Ask Discord itself: only "unknown guild" or "no access" count. Any other error means wait. */
  private async reallyGone(guildId: string): Promise<boolean> {
    if (this.client.guilds.cache.has(guildId)) return false;
    try {
      await this.client.guilds.fetch({ guild: guildId, force: true });
      return false;
    } catch (e) {
      return e instanceof DiscordAPIError && (e.code === 10004 || e.code === 50001);
    }
  }

  /** Someone still pays for this server: wait until the subscription is over. */
  private async stillPaid(guildId: string): Promise<boolean> {
    const rows = await this.db.query(
      `SELECT 1 FROM guild_subscriptions WHERE guild_id = $1 AND active AND provider IN ('stripe', 'discord') AND (current_period_end IS NULL OR current_period_end > now())`,
      [guildId],
    );
    return rows.length > 0;
  }

  async purge(guildId: string): Promise<number> {
    await this.external(guildId);
    const rows = await this.db.transaction(async (m) => {
      let n = 0;
      const del = async (sql: string) => {
        const r = (await m.query(sql, [guildId])) as [unknown[], number];
        n += r[1] ?? 0;
      };
      for (const sql of CHILDREN) await del(sql);
      for (const [t, c] of Object.entries(PURGE)) await del(`DELETE FROM ${t} WHERE ${c} = $1`);
      await m.query(
        `UPDATE bot_events SET guild_name = NULL, user_id = NULL, user_tag = NULL, guild_id = CASE WHEN amount IS NULL THEN NULL ELSE guild_id END WHERE guild_id = $1`,
        [guildId],
      );
      return n;
    });
    this.refs.get(GuildStorageService, { strict: false }).forget(guildId);
    this.refs.get(LogSettingsService, { strict: false }).forget(guildId);
    return rows;
  }

  /** Subscriptions and tokens that live at Twitch and TikTok. */
  private async external(guildId: string): Promise<void> {
    const ids = async (sql: string) => ((await this.db.query(sql, [guildId])) as { id: string }[]).map((r) => r.id);
    const twitch = this.refs.get(TwitchSubscriptionManagerService, { strict: false });
    for (const id of await ids('SELECT id FROM stream_subscriptions WHERE guild_id = $1')) await twitch.removeSubscriptionsFor(id);
    const alerts = this.refs.get(EventAlertsService, { strict: false });
    for (const id of await ids('SELECT id FROM twitch_connections WHERE guild_id = $1')) await alerts.removeEventSubscriptions(id);
    const tiktok = this.refs.get(TikTokService, { strict: false });
    for (const id of await ids('SELECT id FROM tiktok_links WHERE guild_id = $1')) await tiktok.disconnect(guildId, id);
  }
}
