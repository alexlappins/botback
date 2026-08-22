import { Controller, Get, Header, Inject, Query, Sse, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Client } from 'discord.js';
import { Observable } from 'rxjs';
import { Repository } from 'typeorm';

import { SessionGuard } from '../auth/session.guard';
import { GuildMessageStat } from '../dashboard/entities/overview-stats.entities';
import { GuildSubscription } from '../premium/entities/guild-subscription.entity';
import { BotEventsService } from './bot-events.service';
import { BotHealthService } from './bot-health.service';
import { DevGuard } from './dev.guard';
import { BotGuildActivity, BotMetricDaily } from './entities/bot-metrics.entities';
import { MetricsRollupService } from './metrics-rollup.service';

const PERIOD_DAYS: Record<string, number> = { '24h': 1, '7d': 7, '30d': 30, '90d': 90, all: 3650 };

/** Stage 2: dashboard metrics, growth, health and the live event feed. */
@Controller('api/dev/dashboard')
@UseGuards(SessionGuard, DevGuard)
export class DevDashboardController {
  constructor(
    private readonly events: BotEventsService,
    private readonly health: BotHealthService,
    private readonly rollup: MetricsRollupService,
    @InjectRepository(BotMetricDaily)
    private readonly dailyRepo: Repository<BotMetricDaily>,
    @InjectRepository(BotGuildActivity)
    private readonly activityRepo: Repository<BotGuildActivity>,
    @InjectRepository(GuildSubscription)
    private readonly subRepo: Repository<GuildSubscription>,
    @InjectRepository(GuildMessageStat)
    private readonly messageStatRepo: Repository<GuildMessageStat>,
    @Inject(Client) private readonly discord: Client,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async overview(@Query('period') periodRaw?: string) {
    const period = periodRaw && periodRaw in PERIOD_DAYS ? periodRaw : '7d';
    const days = PERIOD_DAYS[period];

    // Read from the precomputed table; only "right now" comes from live state.
    const [series, today, health] = await Promise.all([
      this.rollup.series(Math.max(days * 2, 14)),
      this.rollup.snapshotToday(),
      this.health.snapshot(),
    ]);

    const current = series[series.length - 1] ?? today;
    // Value at the start of the period, and one period before that, so every
    // KPI can show a delta against a comparable window.
    const startIdx = Math.max(0, series.length - 1 - days);
    const prevIdx = Math.max(0, startIdx - days);
    const atStart = series[startIdx];
    const atPrev = series[prevIdx];

    const spark = (pick: (m: BotMetricDaily) => number | null) =>
      series.slice(-Math.min(days, 30)).map((m) => Number(pick(m) ?? 0));

    const sumBetween = (pick: (m: BotMetricDaily) => number | null, from: number, to: number) =>
      series.slice(from, to).reduce((acc, m) => acc + Number(pick(m) ?? 0), 0);

    const installs = sumBetween((m) => m.installs, startIdx, series.length);
    const installsPrev = sumBetween((m) => m.installs, prevIdx, startIdx);
    const uninstalls = sumBetween((m) => m.uninstalls, startIdx, series.length);
    const uninstallsPrev = sumBetween((m) => m.uninstalls, prevIdx, startIdx);

    // commands is a cumulative counter — the period value is its growth.
    const commands = Math.max(0, (current?.commands ?? 0) - (atStart?.commands ?? 0));
    const commandsPrev = Math.max(0, (atStart?.commands ?? 0) - (atPrev?.commands ?? 0));

    const activeGuilds = current?.activeGuilds ?? 0;
    const premiumActive = current?.premiumActive ?? 0;
    const conversion = activeGuilds > 0 ? (premiumActive / activeGuilds) * 100 : 0;
    const prevConversion =
      (atStart?.activeGuilds ?? 0) > 0
        ? ((atStart?.premiumActive ?? 0) / (atStart!.activeGuilds as number)) * 100
        : 0;

    // Churn per the TZ definition: uninstalls / guilds at period start.
    const guildsAtStart = atStart?.guilds ?? current?.guilds ?? 0;
    const churn = guildsAtStart > 0 ? (uninstalls / guildsAtStart) * 100 : 0;

    return {
      period,
      health,
      kpis: {
        guilds: kpi(current?.guilds ?? 0, atStart?.guilds ?? 0, spark((m) => m.guilds)),
        uniqueUsers: kpi(
          current?.uniqueUsers ?? 0,
          atStart?.uniqueUsers ?? 0,
          spark((m) => m.uniqueUsers),
        ),
        // Explicitly NOT a user count — see the metrics section of the TZ.
        reach: kpi(current?.reach ?? 0, atStart?.reach ?? 0, spark((m) => m.reach)),
        installs: kpi(installs, installsPrev, spark((m) => m.installs)),
        uninstalls: kpi(uninstalls, uninstallsPrev, spark((m) => m.uninstalls)),
        premiumActive: kpi(
          premiumActive,
          atStart?.premiumActive ?? 0,
          spark((m) => m.premiumActive),
        ),
        mrrCents: kpi(current?.mrrCents ?? 0, atStart?.mrrCents ?? 0, spark((m) => m.mrrCents)),
        conversionPercent: kpi(round1(conversion), round1(prevConversion), []),
        commands: kpi(commands, commandsPrev, spark((m) => m.commands)),
        churnPercent: kpi(round1(churn), 0, []),
      },
      growth: series.slice(-Math.min(days, 90)).map((m) => ({
        day: m.day,
        installs: m.installs ?? 0,
        uninstalls: m.uninstalls ?? 0,
        net: (m.installs ?? 0) - (m.uninstalls ?? 0),
        guilds: m.guilds ?? 0,
        uniqueUsers: m.uniqueUsers ?? 0,
        mrrCents: m.mrrCents ?? 0,
        commands: m.commands ?? 0,
      })),
      topServers: await this.topServers(),
      errors: await this.errorGroups(days),
    };
  }

  /** Top servers by size, with premium state and 7-day message volume. */
  private async topServers() {
    const guilds = [...this.discord.guilds.cache.values()]
      .sort((a, b) => (b.memberCount ?? 0) - (a.memberCount ?? 0))
      .slice(0, 20);
    if (!guilds.length) return [];

    const ids = guilds.map((g) => g.id);
    const [subs, activity, messages] = await Promise.all([
      this.subRepo.find(),
      this.activityRepo.findByIds(ids),
      this.messageStatRepo
        .createQueryBuilder('s')
        .select('s.guild_id', 'guildId')
        .addSelect('SUM(s.count)::int', 'total')
        .where('s.guild_id IN (:...ids)', { ids })
        .andWhere('s.day >= :since', {
          since: new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10),
        })
        .groupBy('s.guild_id')
        .getRawMany<{ guildId: string; total: number }>(),
    ]);

    const now = Date.now();
    const subByGuild = new Map(subs.map((s) => [s.guildId, s]));
    const activeByGuild = new Map(activity.map((a) => [a.guildId, a]));
    const msgByGuild = new Map(messages.map((m) => [m.guildId, m.total]));

    return guilds.map((g) => {
      const sub = subByGuild.get(g.id);
      return {
        guildId: g.id,
        name: g.name,
        iconUrl: g.iconURL({ size: 64 }),
        members: g.memberCount ?? 0,
        premium: Boolean(
          sub?.active && (!sub.currentPeriodEnd || sub.currentPeriodEnd.getTime() > now),
        ),
        premiumSource: sub?.provider === 'stripe' ? 'stripe' : sub ? 'manual' : null,
        installedAt: g.joinedTimestamp ? new Date(g.joinedTimestamp).toISOString() : null,
        messages7d: msgByGuild.get(g.id) ?? 0,
        lastActiveAt: activeByGuild.get(g.id)?.lastActiveAt ?? null,
        commands: activeByGuild.get(g.id)?.commandsTotal ?? 0,
      };
    });
  }

  /**
   * Errors grouped by type + module rather than listed flat (ТЗ §блок ошибок).
   * Full grouping with stacks and statuses belongs to stage 6; this is the
   * dashboard-level rollup only.
   */
  private async errorGroups(days: number) {
    const since = new Date(Date.now() - days * 86_400_000);
    const rows = await this.events.list({ kinds: ['error'], limit: 200 });
    const groups = new Map<
      string,
      { type: string; module: string; count: number; guilds: Set<string>; first: string; last: string }
    >();
    for (const e of rows) {
      if (e.createdAt < since) continue;
      const type = String(e.meta?.type ?? 'Error');
      const module = String(e.meta?.module ?? 'unknown');
      const key = `${type}::${module}`;
      const at = e.createdAt.toISOString();
      const g = groups.get(key) ?? {
        type,
        module,
        count: 0,
        guilds: new Set<string>(),
        first: at,
        last: at,
      };
      g.count += 1;
      if (e.guildId) g.guilds.add(e.guildId);
      if (at < g.first) g.first = at;
      if (at > g.last) g.last = at;
      groups.set(key, g);
    }
    return [...groups.values()]
      .map((g) => ({ ...g, guilds: g.guilds.size }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);
  }

  @Get('events')
  @Header('Cache-Control', 'no-store')
  async feed(
    @Query('limit') limit?: string,
    @Query('before') before?: string,
    @Query('kinds') kinds?: string,
    @Query('guildId') guildId?: string,
  ) {
    return this.events.list({
      limit: Number(limit) || 50,
      before,
      kinds: kinds ? kinds.split(',').filter(Boolean) : undefined,
      guildId,
    });
  }

  /**
   * Live feed over SSE (ТЗ §техническое: SSE, не polling). One connection per
   * open dashboard; the client merges pushes into the list it already has.
   */
  @Sse('stream')
  stream(): Observable<{ data: string }> {
    return new Observable((subscriber) => {
      const unsubscribe = this.events.onEvent((event) => {
        subscriber.next({ data: JSON.stringify(event) });
      });
      // Keeps proxies from closing an idle connection (nginx: 60s by default).
      const heartbeat = setInterval(() => subscriber.next({ data: '{"kind":"ping"}' }), 25_000);
      return () => {
        clearInterval(heartbeat);
        unsubscribe();
      };
    });
  }
}

function kpi(value: number, previous: number, sparkline: number[]) {
  const delta = value - previous;
  const deltaPercent = previous > 0 ? Math.round((delta / previous) * 1000) / 10 : null;
  return { value, previous, delta, deltaPercent, sparkline };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
