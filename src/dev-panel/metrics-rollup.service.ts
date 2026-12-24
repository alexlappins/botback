import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Client } from 'discord.js';
import { Repository } from 'typeorm';

import { GuildSubscription } from '../premium/entities/guild-subscription.entity';
import { PremiumPayment } from '../premium/entities/premium-payment.entity';
import { BotEvent } from './entities/bot-event.entity';
import {
  BotGuildActivity,
  BotMetricDaily,
  BotUserActivity,
} from './entities/bot-metrics.entities';

const ACTIVE_WINDOW_DAYS = 7;

/** The yearly plan ($49) is one charge for 12 months; monthly prices are far below $20. */
const perMonth = (cents: number) => (cents >= 2000 ? Math.round(cents / 12) : cents);

/**
 * Precomputes the dashboard's numbers into `bot_metric_daily` (ТЗ §метрики:
 * "не считать тяжёлые агрегаты на лету"). Runs hourly, overwriting today's
 * row — so the dashboard reads at most one row per day and the panel opens
 * fast regardless of how many guilds the bot is in.
 */
@Injectable()
export class MetricsRollupService {
  private readonly logger = new Logger(MetricsRollupService.name);

  constructor(
    @InjectRepository(BotMetricDaily)
    private readonly dailyRepo: Repository<BotMetricDaily>,
    @InjectRepository(BotEvent)
    private readonly eventRepo: Repository<BotEvent>,
    @InjectRepository(BotUserActivity)
    private readonly userRepo: Repository<BotUserActivity>,
    @InjectRepository(BotGuildActivity)
    private readonly guildActivityRepo: Repository<BotGuildActivity>,
    @InjectRepository(GuildSubscription)
    private readonly subRepo: Repository<GuildSubscription>,
    @InjectRepository(PremiumPayment)
    private readonly paymentRepo: Repository<PremiumPayment>,
    @Inject(Client) private readonly discord: Client,
  ) {}

  @Cron('7 * * * *')
  async hourly(): Promise<void> {
    await this.snapshotToday().catch((e) =>
      this.logger.error(`metrics rollup failed: ${(e as Error).message}`),
    );
  }

  /** Also runs on boot so a fresh deploy has numbers immediately. */
  async onApplicationBootstrap(): Promise<void> {
    setTimeout(() => void this.hourly(), 30_000);
  }

  async snapshotToday(): Promise<BotMetricDaily> {
    const day = new Date().toISOString().slice(0, 10);
    const dayStart = new Date(`${day}T00:00:00.000Z`);
    const activeSince = new Date(Date.now() - ACTIVE_WINDOW_DAYS * 86_400_000);

    const guilds = this.discord.guilds.cache.size;
    // Reach, NOT users — one person is counted once per server (ТЗ §9).
    const reach = this.discord.guilds.cache.reduce((acc, g) => acc + (g.memberCount ?? 0), 0);

    const [uniqueUsers, installs, uninstalls, errors, commandsRow, activeGuilds, subs] =
      await Promise.all([
        this.userRepo.count(),
        this.countEvents('install', dayStart),
        this.countEvents('uninstall', dayStart),
        this.countEvents('error', dayStart),
        this.guildActivityRepo
          .createQueryBuilder('g')
          .select('COALESCE(SUM(g.commands_total), 0)::int', 'total')
          .getRawOne<{ total: number }>(),
        this.guildActivityRepo
          .createQueryBuilder('g')
          .where('g.last_active_at >= :since', { since: activeSince })
          .getCount(),
        this.subRepo.find(),
      ]);

    const now = Date.now();
    const premiumActive = subs.filter(
      (s) => s.active && (!s.currentPeriodEnd || s.currentPeriodEnd.getTime() > now),
    ).length;

    const row =
      (await this.dailyRepo.findOne({ where: { day } })) ??
      this.dailyRepo.create({ day });
    row.guilds = guilds;
    row.reach = reach;
    row.uniqueUsers = uniqueUsers;
    row.installs = installs;
    row.uninstalls = uninstalls;
    row.errors = errors;
    // commands_total is cumulative; the daily delta is derived at read time.
    row.commands = commandsRow?.total ?? 0;
    row.activeGuilds = activeGuilds;
    row.premiumActive = premiumActive;
    row.mrrCents = await this.computeMrr(premiumActive);
    return this.dailyRepo.save(row);
  }

  private countEvents(kind: string, since: Date): Promise<number> {
    return this.eventRepo
      .createQueryBuilder('e')
      .where('e.kind = :kind', { kind })
      .andWhere('e.created_at >= :since', { since })
      .getCount();
  }

  /**
   * MRR = active paid subscriptions × the price they actually pay, taken from
   * the last real invoice of each guild. Manual grants are worth 0 — they are
   * gifts, not revenue. Falls back to the newest known price when a guild has
   * no invoice yet (first hours after checkout).
   */
  private async computeMrr(premiumActive: number): Promise<number> {
    const paid = await this.paymentRepo
      .createQueryBuilder('p')
      .distinctOn(['p.guild_id'])
      .where('p.provider = :provider', { provider: 'stripe' })
      .andWhere('p.amount > 0')
      .orderBy('p.guild_id')
      .addOrderBy('p.created_at', 'DESC')
      .getMany();

    if (!paid.length) return 0;

    const activeGuildIds = new Set(
      (await this.subRepo.find()).filter((s) => s.active && s.provider === 'stripe').map((s) => s.guildId),
    );
    const monthly = paid
      .filter((p) => activeGuildIds.has(p.guildId))
      .reduce((acc, p) => acc + perMonth(p.amount), 0);

    // Guilds paying but with no invoice recorded yet — price them at the median
    // so MRR doesn't dip on the day someone subscribes.
    const priced = paid.filter((p) => activeGuildIds.has(p.guildId)).length;
    const missing = Math.max(0, Math.min(premiumActive, activeGuildIds.size) - priced);
    const median = perMonth(paid[Math.floor(paid.length / 2)]?.amount ?? 0);
    return monthly + missing * median;
  }

  /** Rows for the growth chart, oldest first. */
  async series(days: number): Promise<BotMetricDaily[]> {
    const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    return this.dailyRepo
      .createQueryBuilder('m')
      .where('m.day >= :since', { since })
      .orderBy('m.day', 'ASC')
      .getMany();
  }
}
