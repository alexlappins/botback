import { BadRequestException, HttpException, Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Cron, Interval } from '@nestjs/schedule';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, Client, type Guild, type GuildTextBasedChannel, PermissionFlagsBits } from 'discord.js';
import { DataSource, IsNull, MoreThan, Repository } from 'typeorm';

import { localNow, validZone } from '../birthdays/birthday-dates';
import { DEFAULT_CARD_STYLE } from '../cards/card-style';
import { fmtInt } from '../cards/card-kit';
import { deliveryEvents } from '../common/delivery-events';
import { SecurityBridge } from '../common/security-bridge.service';
import { AvatarCacheService } from '../leveling/avatar-cache.service';
import { LevelingService } from '../leveling/leveling.service';
import type { RankCardStyle } from '../leveling/rank-card-renderer.service';
import { premiumRequired } from '../premium/plan-limits';
import { PremiumService } from '../premium/premium.service';
import { StreamSubscription } from '../twitch/entities/stream-subscription.entity';
import type { YtVideoInfo } from '../youtube/youtube-api.service';
import { YouTubeService } from '../youtube/youtube.service';
import { RecapSettings, TwitchSession } from './entities/recap.entities';
import { type RecapStat, type WeekRecapData, onAir, renderWeekRecap } from './recap-card';
import { type Week, change, minutesByDay, pairFeed, weekBefore } from './recap-week';

const DAY = 86_400_000;
/** Without Premium: Monday at 10. */
const FREE_DAY = 1;
const FREE_HOUR = 10;
/** A stream that drops and is back this soon is the same stream. */
const SAME_STREAM_MS = 20 * 60_000;
/** Longer than any real stream: the "offline" got lost. */
const LOST_MS = 2 * DAY;
const KEEP_DAYS = 60;
const FEED_DAYS = 21;

@Injectable()
export class RecapService implements OnModuleInit {
  private readonly logger = new Logger(RecapService.name);
  private running = false;
  private history: Promise<void> = Promise.resolve();

  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly bridge: SecurityBridge,
    private readonly leveling: LevelingService,
    private readonly avatars: AvatarCacheService,
    private readonly youtube: YouTubeService,
    readonly premium: PremiumService,
    @InjectDataSource() private readonly db: DataSource,
    @InjectRepository(RecapSettings) private readonly settingsRepo: Repository<RecapSettings>,
    @InjectRepository(TwitchSession) readonly sessions: Repository<TwitchSession>,
    @InjectRepository(StreamSubscription) private readonly subs: Repository<StreamSubscription>,
  ) {}

  onModuleInit(): void {
    this.bridge.streamListeners.push({
      online: (g, sub) => this.streamOn(g, sub),
      offline: (_g, sub) => this.streamOff(sub),
    });
    this.history = this.fillHistory().catch((e: Error) => this.logger.warn(`stream history: ${e.message}`));
  }

  // ── Twitch history ───────────────────────────────────────

  /** Once, on the first start: streams of the last weeks from the dashboard feed. */
  async fillHistory(): Promise<void> {
    if (await this.sessions.count()) return;
    const rows = (await this.db.query(
      `SELECT guild_id AS "guildId", kind, payload->>'userTag' AS tag, created_at AS at FROM log_events
        WHERE type = 'stream' AND kind IN ('stream_online', 'stream_offline') AND created_at > now() - make_interval(days => $1)
        ORDER BY created_at`,
      [FEED_DAYS],
    )) as { guildId: string; kind: string; tag: string; at: Date }[];
    const subs = await this.subs.find({ where: { platform: 'twitch' } });
    const found = pairFeed(rows).flatMap((s) => {
      const sub = subs.find((x) => x.guildId === s.guildId && x.platformUsername === s.tag);
      return sub && (s.endedAt || sub.isLive) ? [{ guildId: s.guildId, subId: sub.id, startedAt: s.startedAt, endedAt: s.endedAt }] : [];
    });
    if (!found.length || (await this.sessions.count())) return;
    await this.sessions.insert(found);
    this.logger.log(`Stream history: ${found.length} streams from the last ${FEED_DAYS} days`);
  }

  async streamOn(guildId: string, subId: string): Promise<void> {
    await this.history;
    if (await this.sessions.findOne({ where: { subId, endedAt: IsNull() } })) return;
    const back = await this.sessions.findOne({ where: { subId, endedAt: MoreThan(new Date(Date.now() - SAME_STREAM_MS)) }, order: { endedAt: 'DESC' } });
    if (back) {
      await this.sessions.update({ id: back.id }, { endedAt: null });
      return;
    }
    const sub = await this.subs.findOne({ where: { id: subId } });
    await this.sessions.insert({ guildId, subId, startedAt: sub?.currentStreamStartedAt ?? new Date(), endedAt: null });
  }

  async streamOff(subId: string): Promise<void> {
    await this.history;
    await this.sessions.update({ subId, endedAt: IsNull() }, { endedAt: new Date() });
  }

  /** An "offline" that never came must not turn into a week on air. */
  private async dropLost(): Promise<void> {
    await this.db.query(
      `DELETE FROM twitch_sessions s WHERE s.ended_at IS NULL
        AND (s.started_at < $1 OR NOT EXISTS (SELECT 1 FROM stream_subscriptions x WHERE x.id::text = s.sub_id AND x.is_live))
        AND s.started_at < now() - interval '10 minutes'`,
      [new Date(Date.now() - LOST_MS)],
    );
  }

  @Cron('25 5 * * *', { name: 'recap.sessions' })
  async forgetOld(): Promise<void> {
    await this.db.query(`DELETE FROM twitch_sessions WHERE started_at < now() - make_interval(days => $1)`, [KEEP_DAYS]).catch((e: Error) => this.logger.warn(`old streams: ${e.message}`));
  }

  // ── settings ─────────────────────────────────────────────

  async settings(guildId: string): Promise<RecapSettings> {
    return (await this.settingsRepo.findOne({ where: { guildId } })) ?? this.settingsRepo.create({ guildId, enabled: false, channelId: null, tz: 'UTC', weekday: FREE_DAY, hour: FREE_HOUR, lastOn: null });
  }

  /** When it really goes out: a chosen day waits in the settings while there is no Premium. */
  when(s: RecapSettings, premium: boolean): { weekday: number; hour: number } {
    return premium ? { weekday: s.weekday, hour: s.hour } : { weekday: FREE_DAY, hour: FREE_HOUR };
  }

  async save(guild: Guild, b: Record<string, unknown>): Promise<void> {
    const s = await this.settings(guild.id);
    if ('channelId' in b) {
      const id = typeof b.channelId === 'string' ? b.channelId : '';
      s.channelId = guild.channels.cache.get(id)?.isTextBased() ? id : null;
    }
    if ('tz' in b) {
      if (!validZone(b.tz)) throw new BadRequestException('Unknown time zone.');
      s.tz = b.tz;
    }
    if ('weekday' in b || 'hour' in b) {
      if (!(await this.premium.isPremium(guild.id))) throw new HttpException(premiumRequired('Choosing the day and the hour is part of Premium.'), 403);
      const n = (v: unknown, max: number, old: number): number => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max ? (v as number) : old);
      s.weekday = n(b.weekday, 6, s.weekday);
      s.hour = n(b.hour, 23, s.hour);
    }
    if (typeof b.enabled === 'boolean') s.enabled = b.enabled;
    if (s.enabled && !s.channelId) throw new BadRequestException('Pick a channel for the recap.');
    await this.settingsRepo.save(s);
  }

  channelProblem(guild: Guild, channelId: string | null): 'gone' | 'write' | 'files' | null {
    if (!channelId) return null;
    const ch = guild.channels.cache.get(channelId);
    const me = guild.members.me;
    if (!ch?.isTextBased() || !me) return 'gone';
    const p = ch.permissionsFor(me);
    if (!p?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) return 'write';
    return p.has(PermissionFlagsBits.AttachFiles) ? null : 'files';
  }

  // ── numbers ──────────────────────────────────────────────

  private async count(sql: string, params: unknown[]): Promise<number> {
    return Number(((await this.db.query(sql, params)) as { n: string | number | null }[])[0]?.n ?? 0);
  }

  private async numbers(guildId: string, w: Week): Promise<{ streams: number; days: number[]; onAir: number; members: number; messages: number }> {
    const [from, to] = [w.edges[0], w.edges[7]];
    const list = await this.sessions
      .createQueryBuilder('s')
      .where('s.guild_id = :guildId AND s.started_at < :to AND (s.ended_at IS NULL OR s.ended_at > :from)', { guildId, from, to })
      .getMany();
    const days = minutesByDay(list, w.edges);
    const iso = (d: Date): string => d.toISOString().slice(0, 10);
    return {
      streams: list.filter((s) => s.startedAt >= from).length,
      days,
      onAir: days.reduce((a, b) => a + b, 0),
      members: await this.count(`SELECT count(*) AS n FROM guild_members_seen WHERE guild_id = $1 AND first_seen_at >= $2 AND first_seen_at < $3`, [guildId, from, to]),
      // Counted per UTC day: seven of them, those that make up most of the local week.
      messages: await this.count(`SELECT sum(count) AS n FROM guild_message_stats WHERE guild_id = $1 AND day >= $2 AND day < $3`, [guildId, iso(new Date(from.getTime() + DAY / 2)), iso(new Date(to.getTime() + DAY / 2))]),
    };
  }

  private async top(guild: Guild, w: Week): Promise<WeekRecapData['top']> {
    const rows = (await this.db.query(
      `SELECT discord_id AS id, sum(xp_amount)::int AS xp FROM xp_events_log
        WHERE server_id = $1 AND created_at >= $2 AND created_at < $3 AND event_type IN ('chat', 'voice', 'watch')
        GROUP BY discord_id HAVING sum(xp_amount) > 0 ORDER BY xp DESC, discord_id LIMIT 10`,
      [guild.id, w.edges[0], w.edges[7]],
    )) as { id: string; xp: number }[];
    if (!rows.length) return [];
    const here = await guild.members.fetch({ user: rows.map((r) => r.id) }).catch(() => null);
    return rows
      .flatMap((r) => {
        const m = here?.get(r.id);
        return m && !m.user.bot ? [{ name: m.displayName, avatar: m.displayAvatarURL({ extension: 'png', size: 64 }), xp: Number(r.xp) }] : [];
      })
      .slice(0, 3);
  }

  /** The most viewed of the videos this server was told about, with numbers asked from YouTube right now. */
  private async best(guildId: string, w: Week): Promise<(YtVideoInfo & { channel: string }) | null> {
    if (!this.youtube.api.configured() || !this.youtube.api.roomForExtras()) return null;
    const ids = (await this.db.query(`SELECT video_id AS id FROM youtube_posts WHERE guild_id = $1 AND state <> 'upcoming' AND posted_at >= $2 AND posted_at < $3 ORDER BY posted_at DESC LIMIT 50`, [
      guildId,
      w.edges[0],
      w.edges[7],
    ])) as { id: string }[];
    if (!ids.length) return null;
    const list = await this.youtube.api.videos(ids.map((x) => x.id)).catch((e: Error) => {
      this.logger.warn(`recap videos of ${guildId}: ${e.message}`);
      return [] as YtVideoInfo[];
    });
    const v = list.sort((a, b) => b.views - a.views)[0];
    if (!v) return null;
    return { ...v, channel: (await this.youtube.channels.findOne({ where: { channelId: v.channelId } }))?.title ?? '' };
  }

  /** Null = a quiet week: no streams and no videos. */
  async data(guild: Guild, s: RecapSettings, now = new Date()): Promise<{ card: WeekRecapData; videoId: string | null } | null> {
    await this.history;
    await this.dropLost();
    const w = weekBefore(s.tz, now);
    const n = await this.numbers(guild.id, w);
    const best = await this.best(guild.id, w);
    if (!n.onAir && !best) return null;
    const premium = await this.premium.isPremium(guild.id);
    const old = weekBefore(s.tz, now, 1);
    // The bot must have seen the whole week before to compare with it.
    const p = premium && guild.joinedAt && guild.joinedAt < old.edges[0] ? await this.numbers(guild.id, old) : null;
    const d = (a: number, b: number | undefined): number | undefined => (b === undefined ? undefined : change(a, b));
    const stats: RecapStat[] = [];
    if (n.onAir) {
      if (n.streams) stats.push({ label: 'STREAMS', value: fmtInt(n.streams), delta: d(n.streams, p?.streams) });
      stats.push({ label: 'ON AIR', value: onAir(n.onAir), delta: d(n.onAir, p?.onAir) });
    }
    stats.push({ label: 'NEW MEMBERS', value: n.members ? `+${fmtInt(n.members)}` : '0', delta: d(n.members, p?.members) });
    stats.push({ label: 'MESSAGES', value: fmtInt(n.messages), delta: d(n.messages, p?.messages) });
    return {
      card: {
        server: guild.name,
        period: w.period,
        stats,
        days: n.onAir ? n.days.map((min, i) => ({ label: w.labels[i], min })) : [],
        top: await this.top(guild, w),
        best: best && { title: best.title, thumbUrl: best.thumbUrl, views: best.views, line: best.channel },
      },
      videoId: best?.id ?? null,
    };
  }

  // ── sending ──────────────────────────────────────────────

  private async style(guildId: string): Promise<RankCardStyle> {
    return ((await this.leveling.peekSettings(guildId).catch(() => null)) ?? DEFAULT_CARD_STYLE) as RankCardStyle;
  }

  private draw(guildId: string, card: WeekRecapData): Promise<Buffer> {
    return this.style(guildId).then((style) => renderWeekRecap(card, style, (url) => this.avatars.get(url)));
  }

  private async post(guild: Guild, ch: GuildTextBasedChannel, r: { card: WeekRecapData; videoId: string | null }): Promise<void> {
    const png = await this.draw(guild.id, r.card);
    await ch.send({
      content: `📅 **Week in review** · ${r.card.period}`,
      files: [new AttachmentBuilder(png, { name: 'week.png', description: r.card.stats.map((x) => `${x.label.toLowerCase()}: ${x.value}`).join(', ') })],
      components: r.videoId ? [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Watch on YouTube').setURL(`https://www.youtube.com/watch?v=${r.videoId}`))] : [],
      allowedMentions: { parse: [] },
    });
  }

  /** The button in the dashboard. */
  async sendNow(guild: Guild): Promise<void> {
    const s = await this.settings(guild.id);
    const problem = this.channelProblem(guild, s.channelId);
    if (!s.channelId || problem) throw new BadRequestException(problem ? "I can't write or send pictures in this channel. Check my permissions there." : 'Pick a channel and save first.');
    const r = await this.data(guild, s);
    if (!r) throw new BadRequestException('There were no Twitch streams or YouTube videos in the last seven days, so there is nothing to show yet.');
    await this.post(guild, guild.channels.cache.get(s.channelId) as GuildTextBasedChannel, r);
  }

  @Interval(5 * 60_000)
  async sweep(now = new Date()): Promise<void> {
    if (this.running || !this.client.isReady()) return;
    this.running = true;
    try {
      for (const s of await this.settingsRepo.find({ where: { enabled: true } })) {
        const guild = this.client.guilds.cache.get(s.guildId);
        if (guild?.available && s.channelId) await this.turn(guild, s, now).catch((e: Error) => this.logger.warn(`recap in ${s.guildId}: ${e.message}`));
      }
    } catch (e) {
      this.logger.warn(`recaps: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  async turn(guild: Guild, s: RecapSettings, now = new Date()): Promise<boolean> {
    const p = localNow(s.tz, now);
    const { weekday, hour } = this.when(s, await this.premium.isPremium(guild.id));
    const on = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
    if (new Date(`${on}T00:00:00Z`).getUTCDay() !== weekday || p.hour < hour || s.lastOn === on) return false;
    const problem = this.channelProblem(guild, s.channelId);
    if (problem) {
      // Not marked: the recap comes the same day once this is fixed.
      if (problem === 'write') deliveryEvents.emit('failed', { guildId: guild.id, kind: 'recap', channelId: s.channelId! });
      return false;
    }
    // Marked first, so a crash in the middle can't post the same week twice.
    await this.settingsRepo.update({ guildId: guild.id }, { lastOn: on });
    try {
      const r = await this.data(guild, s, now);
      if (!r) return false;
      await this.post(guild, guild.channels.cache.get(s.channelId!) as GuildTextBasedChannel, r);
      return true;
    } catch (e) {
      await this.settingsRepo.update({ guildId: guild.id }, { lastOn: s.lastOn });
      throw e;
    }
  }

  /** The last seven days, or a made-up week when there is nothing yet. */
  async preview(guild: Guild): Promise<{ png: Buffer; sample: boolean }> {
    const s = await this.settings(guild.id);
    const r = await this.data(guild, s).catch((e: Error) => {
      this.logger.warn(`recap preview ${guild.id}: ${e.message}`);
      return null;
    });
    if (r) return { png: await this.draw(guild.id, r.card), sample: false };
    const premium = await this.premium.isPremium(guild.id);
    const w = weekBefore(s.tz);
    const add = (delta: number) => (premium ? { delta } : {});
    const mins = [0, 185, 0, 210, 95, 300, 150];
    return {
      png: await this.draw(guild.id, {
        server: guild.name,
        period: w.period,
        stats: [
          { label: 'STREAMS', value: '5', ...add(25) },
          { label: 'ON AIR', value: onAir(940), ...add(22) },
          { label: 'NEW MEMBERS', value: '+38', ...add(-12) },
          { label: 'MESSAGES', value: '4 210', ...add(9) },
        ],
        days: mins.map((min, i) => ({ label: w.labels[i], min })),
        top: [
          { name: 'Luna', avatar: null, xp: 4820 },
          { name: 'Kai', avatar: null, xp: 3975 },
          { name: 'Mori', avatar: null, xp: 2640 },
        ],
        best: null,
      }),
      sample: true,
    };
  }
}
