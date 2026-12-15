import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ChannelType, Client, Guild, GuildMFALevel } from 'discord.js';

import { LogEvent } from '../logs/entities/log-event.entity';
import { AlertSettings } from '../logs/entities/alert-settings.entity';
import { SecuritySettings } from '../security/entities/security.entities';
import { ServerSnapshot } from '../security/entities/snapshot.entity';
import { XpEventLog } from '../leveling/entities/xp-event-log.entity';
import { UserXp } from '../leveling/entities/user-xp.entity';
import { PremiumService } from '../premium/premium.service';
import { EmojiUsage, GuildMessageStat, InviteAttribution } from './entities/overview-stats.entities';

/** §2 — milestone ladder. Extend freely; the maths adapts. */
export const RANKS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

const RETENTION_WINDOW_DAYS = 14;

@Injectable()
export class OverviewService {
  private readonly logger = new Logger(OverviewService.name);

  constructor(
    @InjectRepository(GuildMessageStat)
    private readonly messageStatRepo: Repository<GuildMessageStat>,
    @InjectRepository(EmojiUsage)
    private readonly emojiRepo: Repository<EmojiUsage>,
    @InjectRepository(InviteAttribution)
    private readonly inviteRepo: Repository<InviteAttribution>,
    @InjectRepository(LogEvent)
    private readonly logRepo: Repository<LogEvent>,
    @InjectRepository(XpEventLog)
    private readonly xpLogRepo: Repository<XpEventLog>,
    @InjectRepository(UserXp)
    private readonly xpRepo: Repository<UserXp>,
    @InjectRepository(SecuritySettings)
    private readonly securityRepo: Repository<SecuritySettings>,
    @InjectRepository(AlertSettings)
    private readonly alertRepo: Repository<AlertSettings>,
    @InjectRepository(ServerSnapshot)
    private readonly snapshotRepo: Repository<ServerSnapshot>,
    private readonly premium: PremiumService,
    @Inject(Client) private readonly client: Client,
  ) {}

  /** §"API" — one payload for the whole page, 30s client cache. */
  async getOverview(
    guildId: string,
    period: 'month' | 'all',
    emojiPeriod: 'month' | 'all' = 'month',
  ): Promise<Record<string, unknown>> {
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) throw new Error('Bot is not on this server');
    const isPremium = await this.premium.isPremium(guildId);

    const [server, milestone, security, invites, emojis, members, events] = await Promise.all([
      this.serverInfo(guild),
      this.milestone(guild, isPremium),
      this.securityScore(guild),
      this.topInvites(guild, isPremium),
      this.topEmojis(guildId, emojiPeriod === 'all' && isPremium ? 'all' : 'month'),
      this.topMembers(guild, period === 'all' && isPremium ? 'all' : 'month'),
      this.recentEvents(guildId),
    ]);

    return {
      server,
      milestone,
      security,
      invites,
      emojis,
      members,
      events,
      premium: isPremium,
      period,
      emojiPeriod,
    };
  }

  // ── Insights: growth, activity by hour, records ─────────
  // Read-only and built only from data the bot already stores (join/leave
  // log, per-day message counters, XP events). Cached for a minute per server.
  private readonly insightsCache = new Map<string, { at: number; data: Record<string, unknown> }>();

  async getInsights(guildId: string): Promise<Record<string, unknown>> {
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) throw new Error('Bot is not on this server');
    const hit = this.insightsCache.get(guildId);
    if (hit && Date.now() - hit.at < 60_000) return hit.data;

    const DAYS = 30;
    const now = Date.now();
    const dayKey = (offset: number) => new Date(now - offset * 86_400_000).toISOString().slice(0, 10);
    const days = Array.from({ length: DAYS }, (_, i) => dayKey(DAYS - 1 - i)); // oldest → today (UTC)
    const since30 = new Date(`${days[0]}T00:00:00.000Z`);
    const since7 = new Date(now - 7 * 86_400_000);

    const [flowRows, msgRows, hourRows, topRows] = await Promise.all([
      this.logRepo
        .createQueryBuilder('e')
        .select("to_char(e.created_at, 'YYYY-MM-DD')", 'day')
        .addSelect('e.kind', 'kind')
        .addSelect('COUNT(*)', 'n')
        .where('e.guild_id = :guildId', { guildId })
        .andWhere('e.kind IN (:...kinds)', { kinds: ['member_join', 'member_leave', 'member_kick'] })
        .andWhere('e.created_at >= :since', { since: since30 })
        .groupBy("to_char(e.created_at, 'YYYY-MM-DD')")
        .addGroupBy('e.kind')
        .getRawMany<{ day: string; kind: string; n: string }>(),
      this.messageStatRepo
        .createQueryBuilder('s')
        .where('s.guild_id = :guildId', { guildId })
        .andWhere('s.day IN (:...days)', { days })
        .getMany(),
      this.xpLogRepo
        .createQueryBuilder('x')
        .select('EXTRACT(DOW FROM x.created_at)::int', 'dow')
        .addSelect('EXTRACT(HOUR FROM x.created_at)::int', 'hour')
        .addSelect('COUNT(*)', 'n')
        .where('x.server_id = :guildId', { guildId })
        .andWhere('x.event_type IN (:...types)', { types: ['chat', 'voice'] })
        .andWhere('x.created_at >= :since', { since: since7 })
        .groupBy('EXTRACT(DOW FROM x.created_at)::int')
        .addGroupBy('EXTRACT(HOUR FROM x.created_at)::int')
        .getRawMany<{ dow: number; hour: number; n: string }>(),
      this.xpLogRepo
        .createQueryBuilder('x')
        .select('x.discord_id', 'id')
        .addSelect('SUM(x.xp_amount)', 'xp')
        .where('x.server_id = :guildId', { guildId })
        .andWhere('x.event_type IN (:...types)', { types: ['chat', 'voice', 'watch'] })
        .andWhere('x.created_at >= :since', { since: since7 })
        .groupBy('x.discord_id')
        .orderBy('SUM(x.xp_amount)', 'DESC')
        .limit(1)
        .getRawMany<{ id: string; xp: string }>(),
    ]);

    const joins = new Map<string, number>();
    const leaves = new Map<string, number>();
    for (const r of flowRows) {
      const target = r.kind === 'member_join' ? joins : leaves;
      target.set(r.day, (target.get(r.day) ?? 0) + Number(r.n));
    }
    const msgs = new Map(msgRows.map((r) => [r.day, r.count]));

    // Member count per day, walked back from today's real count using the
    // join/leave log — an estimate, exact only if the log is complete.
    const membersByDay: number[] = new Array<number>(DAYS).fill(0);
    let running = guild.memberCount;
    for (let i = DAYS - 1; i >= 0; i--) {
      membersByDay[i] = Math.max(0, running);
      running = running - (joins.get(days[i]) ?? 0) + (leaves.get(days[i]) ?? 0);
    }
    const growth = days.map((day, i) => ({
      day,
      members: membersByDay[i],
      joins: joins.get(day) ?? 0,
      leaves: leaves.get(day) ?? 0,
      messages: msgs.get(day) ?? 0,
    }));

    // 7×24 activity grid in UTC (rows: Sunday..Saturday); the client shifts it
    // to the viewer's time zone. Counts are XP events, i.e. "active moments".
    const hours: number[][] = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
    for (const r of hourRows) {
      const d = Number(r.dow);
      const h = Number(r.hour);
      if (d >= 0 && d < 7 && h >= 0 && h < 24) hours[d][h] = Number(r.n);
    }

    const week = growth.slice(-7);
    const best = <T extends { day: string }>(rows: T[], pick: (r: T) => number) => {
      let top: T | null = null;
      for (const r of rows) if (pick(r) > 0 && (!top || pick(r) > pick(top))) top = r;
      return top ? { day: top.day, count: pick(top) } : null;
    };
    let topMember: { id: string; tag: string; avatarUrl: string | null; xp: number } | null = null;
    if (topRows[0] && Number(topRows[0].xp) > 0) {
      const id = topRows[0].id;
      const user =
        guild.members.cache.get(id)?.user ??
        this.client.users.cache.get(id) ??
        (await this.client.users.fetch(id).catch(() => null));
      topMember = {
        id,
        tag: user?.username ?? id,
        avatarUrl: user?.displayAvatarURL({ size: 64 }) ?? null,
        xp: Number(topRows[0].xp),
      };
    }

    const data = {
      growth,
      hours,
      records: {
        bestMessageDay: best(week, (r) => r.messages),
        bestJoinDay: best(week, (r) => r.joins),
        topMember,
      },
      generatedAt: new Date(now).toISOString(),
    };
    this.insightsCache.set(guildId, { at: now, data });
    if (this.insightsCache.size > 500) this.insightsCache.clear();
    return data;
  }

  /** Lightweight endpoint polled every 10s (online + live badge). */
  liveStats(guildId: string): { online: number; voice: number } {
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) return { online: 0, voice: 0 };
    return { online: this.countOnline(guild), voice: this.countVoice(guild) };
  }

  private countOnline(guild: Guild): number {
    let online = 0;
    for (const m of guild.members.cache.values()) {
      const status = m.presence?.status;
      if (status && status !== 'offline') online += 1;
    }
    return online;
  }

  private countVoice(guild: Guild): number {
    let voice = 0;
    for (const ch of guild.channels.cache.values()) {
      if (ch.type === ChannelType.GuildVoice || ch.type === ChannelType.GuildStageVoice) {
        voice += ch.members.size;
      }
    }
    return voice;
  }

  // ── §1 Server info hero ─────────────────────────────────

  private async serverInfo(guild: Guild) {
    const owner = await this.client.users.fetch(guild.ownerId).catch(() => null);
    const today = new Date();
    const dayKey = (offset: number) =>
      new Date(today.getTime() - offset * 86_400_000).toISOString().slice(0, 10);

    const days14 = Array.from({ length: 14 }, (_, i) => dayKey(i));
    const rows = await this.messageStatRepo
      .createQueryBuilder('s')
      .where('s.guild_id = :guildId', { guildId: guild.id })
      .andWhere('s.day IN (:...days)', { days: days14 })
      .getMany();
    const byDay = new Map(rows.map((r) => [r.day, r.count]));
    const sum = (from: number, to: number) =>
      days14.slice(from, to).reduce((acc, d) => acc + (byDay.get(d) ?? 0), 0);
    const last7 = sum(0, 7);
    const prev7 = sum(7, 14);
    const trendPercent = prev7 > 0 ? Math.round(((last7 - prev7) / prev7) * 100) : null;

    // Joins in the last 24h — the "+N today" line under Members.
    const since = new Date(Date.now() - 86_400_000);
    const joinedToday = await this.logRepo
      .createQueryBuilder('e')
      .where('e.guild_id = :guildId', { guildId: guild.id })
      .andWhere('e.kind = :kind', { kind: 'member_join' })
      .andWhere('e.created_at >= :since', { since })
      .getCount();

    const ageMs = Date.now() - guild.createdTimestamp;
    const years = Math.floor(ageMs / (365.25 * 86_400_000));
    const months = Math.floor((ageMs % (365.25 * 86_400_000)) / (30.44 * 86_400_000));

    return {
      id: guild.id,
      name: guild.name,
      iconUrl: guild.iconURL({ size: 128 }),
      ownerTag: owner?.username ?? null,
      createdAt: new Date(guild.createdTimestamp).toISOString(),
      ageYears: years,
      ageMonths: months,
      boostLevel: guild.premiumTier,
      partnered: guild.features.includes('PARTNERED'),
      verified: guild.features.includes('VERIFIED'),
      members: guild.memberCount,
      joinedToday,
      online: this.countOnline(guild),
      voice: this.countVoice(guild),
      messages7d: last7,
      messagesTrendPercent: trendPercent,
    };
  }

  // ── §2 Milestones ───────────────────────────────────────

  private async milestone(guild: Guild, isPremium: boolean) {
    const members = guild.memberCount;
    const currentRank = RANKS.find((r) => r > members) ?? RANKS[RANKS.length - 1];
    const idx = RANKS.indexOf(currentRank);
    const previousRank = idx > 0 ? RANKS[idx - 1] : 0;
    const span = Math.max(1, currentRank - previousRank);
    const progressPercent = Math.min(100, Math.max(0, ((members - previousRank) / span) * 100));

    const step = span / 10;
    const submilestones = Array.from({ length: 11 }, (_, i) => Math.round(previousRank + step * i));

    // est. days — growth speed over the last 14 days (Premium only, §"Premium-gated").
    let estDays: number | null = null;
    if (isPremium) {
      const since = new Date(Date.now() - RETENTION_WINDOW_DAYS * 86_400_000);
      const joins = await this.logRepo
        .createQueryBuilder('e')
        .where('e.guild_id = :guildId', { guildId: guild.id })
        .andWhere('e.kind = :kind', { kind: 'member_join' })
        .andWhere('e.created_at >= :since', { since })
        .getCount();
      const perDay = joins / RETENTION_WINDOW_DAYS;
      if (perDay > 0.05) estDays = Math.ceil((currentRank - members) / perDay);
    }

    return {
      ranks: RANKS,
      members,
      currentRank,
      previousRank,
      rankIndex: idx + 1,
      ranksTotal: RANKS.length,
      progressPercent: Math.round(progressPercent),
      submilestones,
      remaining: Math.max(0, currentRank - members),
      estDays,
    };
  }

  // ── §3.1 Security score ─────────────────────────────────

  private async securityScore(guild: Guild) {
    const [sec, alerts, snapshot] = await Promise.all([
      this.securityRepo.findOne({ where: { guildId: guild.id } }),
      this.alertRepo.findOne({ where: { guildId: guild.id } }),
      this.snapshotRepo
        .createQueryBuilder('s')
        .where('s.guild_id = :guildId', { guildId: guild.id })
        .andWhere('s.created_at >= :since', { since: new Date(Date.now() - 30 * 86_400_000) })
        .getCount(),
    ]);

    const checks = [
      {
        key: 'mfa',
        // Discord never exposes another user's 2FA flag; the server-wide
        // "require 2FA for moderation" setting is the honest equivalent.
        ok: guild.mfaLevel === GuildMFALevel.Elevated,
        tab: 'overview',
      },
      {
        key: 'antiRaid',
        ok: Boolean(sec && (sec.antiRaidAction !== 'alert' || sec.ageFilterEnabled)),
        tab: 'antiraid',
      },
      { key: 'antiNuke', ok: Boolean(sec && sec.antiNukeAction !== 'alert'), tab: 'antinuke' },
      { key: 'snapshot', ok: snapshot > 0, tab: 'snapshots' },
      { key: 'watchdog', ok: Boolean(alerts?.enabled), tab: 'alerts' },
    ];
    return { score: checks.filter((c) => c.ok).length * 20, checks };
  }

  // ── §4.1 Top invite sources ─────────────────────────────

  private async topInvites(guild: Guild, isPremium: boolean) {
    const rows = await this.inviteRepo
      .createQueryBuilder('a')
      .select('a.invite_code', 'code')
      .addSelect('MAX(a.inviter_tag)', 'inviterTag')
      .addSelect('COUNT(*)::int', 'joined')
      .where('a.guild_id = :guildId', { guildId: guild.id })
      .groupBy('a.invite_code')
      .orderBy('COUNT(*)', 'DESC')
      .limit(5)
      .getRawMany<{ code: string; inviterTag: string | null; joined: number }>();

    if (!rows.length) return [];

    // Retention: of the members who joined ≥14 days ago through this invite,
    // how many are still on the server (Premium-only figure).
    const cutoff = new Date(Date.now() - RETENTION_WINDOW_DAYS * 86_400_000);
    const out = [];
    for (const row of rows) {
      let retention: number | null = null;
      if (isPremium) {
        const matured = await this.inviteRepo.find({
          where: { guildId: guild.id, inviteCode: row.code },
          select: ['userId', 'joinedAt'],
        });
        const old = matured.filter((m) => m.joinedAt < cutoff);
        if (old.length) {
          const stillHere = old.filter((m) => guild.members.cache.has(m.userId)).length;
          retention = Math.round((stillHere / old.length) * 100);
        }
      }
      out.push({ ...row, retention });
    }
    return out;
  }

  // ── §4.2.1 Top emojis ───────────────────────────────────

  private async topEmojis(guildId: string, period: 'month' | 'all') {
    const qb = this.emojiRepo
      .createQueryBuilder('e')
      .select('e.emoji_key', 'key')
      .addSelect('MAX(e.emoji_name)', 'name')
      .addSelect('MAX(e.display)', 'display')
      .addSelect('bool_or(e.is_custom)', 'isCustom')
      .addSelect('COUNT(*)::int', 'count')
      .where('e.guild_id = :guildId', { guildId });

    // "This Month" starts on the 1st, same rule as Top Members.
    if (period === 'month') {
      const monthStart = new Date();
      monthStart.setUTCDate(1);
      monthStart.setUTCHours(0, 0, 0, 0);
      qb.andWhere('e.created_at >= :since', { since: monthStart });
    }

    const rows = await qb
      .groupBy('e.emoji_key')
      .orderBy('COUNT(*)', 'DESC')
      .limit(3)
      .getRawMany<{ key: string; name: string; display: string; isCustom: boolean; count: number }>();
    // Animated custom emojis are stored as <a:name:id>; the CDN needs .gif for them.
    return rows.map((r) => ({ ...r, animated: r.isCustom && r.display.startsWith('<a:') }));
  }

  // ── §4.2.2 Top active members ───────────────────────────

  private async topMembers(guild: Guild, period: 'month' | 'all') {
    let rows: { discordId: string; xp: number }[];
    if (period === 'all') {
      const all = await this.xpRepo.find({
        where: { serverId: guild.id },
        order: { totalXp: 'DESC' },
        take: 5,
      });
      rows = all.map((r) => ({ discordId: r.discordId, xp: Number(BigInt(r.totalXp)) }));
    } else {
      const monthStart = new Date();
      monthStart.setUTCDate(1);
      monthStart.setUTCHours(0, 0, 0, 0);
      rows = await this.xpLogRepo
        .createQueryBuilder('x')
        .select('x.discord_id', 'discordId')
        .addSelect('SUM(x.xp_amount)::int', 'xp')
        .where('x.server_id = :guildId', { guildId: guild.id })
        .andWhere('x.created_at >= :since', { since: monthStart })
        .andWhere("x.event_type IN ('chat','voice','watch')")
        .groupBy('x.discord_id')
        .orderBy('SUM(x.xp_amount)', 'DESC')
        .limit(5)
        .getRawMany<{ discordId: string; xp: number }>();
    }

    return Promise.all(
      rows.map(async (r) => {
        const member =
          guild.members.cache.get(r.discordId) ??
          (await guild.members.fetch(r.discordId).catch(() => null));
        const xpRow = await this.xpRepo.findOne({
          where: { serverId: guild.id, discordId: r.discordId },
        });
        const level = xpRow?.level ?? 0;
        const isMod = member?.permissions.has('ManageMessages') ?? false;
        return {
          discordId: r.discordId,
          tag: member?.user.username ?? r.discordId,
          avatarUrl: member?.user.displayAvatarURL({ size: 64 }) ?? null,
          xp: Number(r.xp),
          level,
          badge: isMod ? 'Moderator' : level >= 30 ? 'MVP' : level >= 15 ? 'Elite' : 'Regular',
        };
      }),
    );
  }

  // ── §4.3 Recent events ──────────────────────────────────

  private async recentEvents(guildId: string) {
    const rows = await this.logRepo.find({
      where: { guildId },
      order: { createdAt: 'DESC' },
      take: 5,
    });
    const guild = this.client.guilds.cache.get(guildId);
    return rows.map((r) => this.normalizeEvent(r, guild));
  }

  /**
   * log_events.payload is a free-form bag whose shape grew per listener. The
   * dashboard needs one predictable structure — actor / target / channel /
   * reason / meta — so the feed can render a sentence per kind (правки §5).
   * Legacy rows written before this change still map correctly.
   */
  private normalizeEvent(row: LogEvent, guild?: Guild) {
    const p = (row.payload ?? {}) as Record<string, unknown>;
    const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

    const person = (
      id: unknown,
      tag: unknown,
      avatar?: unknown,
    ): { id: string | null; tag: string; avatarUrl: string | null } | null => {
      const tagStr = str(tag);
      const idStr = str(id);
      if (!tagStr && !idStr) return null;
      return {
        id: idStr,
        tag: tagStr ?? idStr ?? 'unknown',
        avatarUrl: str(avatar) ?? this.avatarFor(idStr, guild),
      };
    };

    const member = person(p.userId, p.userTag, p.avatarUrl);
    const executor = person(p.executorId, p.executorTag);
    const author = person(p.authorId, p.authorTag);
    const channel =
      str(p.channelId) || str(p.channelName)
        ? { id: str(p.channelId), name: str(p.channelName) ?? this.channelName(p.channelId, guild) }
        : null;

    // Who acted vs who it happened to differs per kind — see the templates.
    let actor = member;
    let target: typeof member = null;
    switch (row.kind) {
      case 'member_kick':
      case 'ban_add':
      case 'member_warn':
      case 'timeout':
      case 'timeout_remove':
        actor = executor;
        target = member;
        break;
      case 'message_delete':
        actor = executor; // null when the author deleted their own message
        target = author;
        break;
      case 'message_edit':
        actor = author;
        break;
      default:
        break;
    }

    const known = new Set([
      'userId',
      'userTag',
      'avatarUrl',
      'executorId',
      'executorTag',
      'authorId',
      'authorTag',
      'channelId',
      'channelName',
      'reason',
    ]);
    const meta: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(p)) if (!known.has(k)) meta[k] = v;

    return {
      id: row.id,
      kind: row.kind,
      createdAt: row.createdAt,
      actor,
      target,
      channel,
      reason: str(p.reason),
      meta,
      // Kept so anything still reading the raw bag keeps working.
      payload: row.payload,
    };
  }

  private avatarFor(userId: string | null, guild?: Guild): string | null {
    if (!userId) return null;
    const user = guild?.members.cache.get(userId)?.user ?? this.client.users.cache.get(userId);
    return user?.displayAvatarURL({ size: 32 }) ?? null;
  }

  private channelName(channelId: unknown, guild?: Guild): string | null {
    if (typeof channelId !== 'string') return null;
    const ch = guild?.channels.cache.get(channelId);
    return ch && 'name' in ch ? ch.name : null;
  }
}
