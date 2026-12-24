import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  GuildScheduledEventStatus,
  PermissionFlagsBits,
  type Guild,
  type MessageCreateOptions,
  type TextChannel,
} from 'discord.js';
import { Repository } from 'typeorm';

import { DEFAULT_CARD_STYLE } from '../cards/card-style';
import { LevelingService } from '../leveling/leveling.service';
import type { RankCardStyle } from '../leveling/rank-card-renderer.service';
import { BotPersonalizationService } from '../personalization/bot-personalization.service';
import { PREMIUM_LIMITS, limitsFor, premiumRequired } from '../premium/plan-limits';
import { PremiumService } from '../premium/premium.service';
import { compact, defuse, fillTemplate, pingText, reachedMilestone, spanText } from '../tiktok/tiktok.util';
import { YouTubeBell, YouTubeChannel, YouTubeLink, YouTubePost, YouTubeSettings, YouTubeVideo } from './entities/youtube.entities';
import { YouTubeApiService, type YtChannelInfo } from './youtube-api.service';
import { type YtCardData, renderYtCard, renderYtMilestone } from './youtube-cards';
import { SUB_STEPS, parseChannel } from './youtube.util';

export const DEFAULT_VIDEO_TEMPLATE = '{ping} ▶️ New on YouTube from **{creator}**!';
export const DEFAULT_LIVE_TEMPLATE = '{ping} 🔴 **{creator}** is live on YouTube!';
export const DEFAULT_YT_COUNTER = '▶️ YouTube: {count}';
export const YT_BELL = 'yt-bell';
export type YtPreview = 'video' | 'short' | 'upcoming' | 'live' | 'ended' | 'views' | 'subscribers';

const snowflake = (v: unknown): string | null => (typeof v === 'string' && /^\d{5,32}$/.test(v) ? v : null);

/** Channels, settings, drawing and sending. The watcher decides when; this class knows how. */
@Injectable()
export class YouTubeService {
  private readonly logger = new Logger(YouTubeService.name);

  constructor(
    @InjectRepository(YouTubeChannel) readonly channels: Repository<YouTubeChannel>,
    @InjectRepository(YouTubeLink) readonly links: Repository<YouTubeLink>,
    @InjectRepository(YouTubeSettings) readonly settingsRepo: Repository<YouTubeSettings>,
    @InjectRepository(YouTubeVideo) readonly videos: Repository<YouTubeVideo>,
    @InjectRepository(YouTubePost) readonly posts: Repository<YouTubePost>,
    @InjectRepository(YouTubeBell) readonly bells: Repository<YouTubeBell>,
    @Inject(Client) readonly client: Client,
    readonly api: YouTubeApiService,
    readonly premium: PremiumService,
    private readonly leveling: LevelingService,
    private readonly personalization: BotPersonalizationService,
  ) {}

  // ── Channels ────────────────────────────────────────────

  guildLinks(guildId: string): Promise<YouTubeLink[]> {
    return this.links.find({ where: { guildId }, order: { createdAt: 'ASC' } });
  }
  /** Links that post right now: the oldest ones within the plan. The rest stay stored and resume with Premium. */
  async runningLinks(guildId: string, premium: boolean): Promise<YouTubeLink[]> {
    return (await this.guildLinks(guildId)).slice(0, limitsFor(premium).youtubeChannels);
  }

  async saveChannel(i: YtChannelInfo): Promise<YouTubeChannel> {
    const row = (await this.channels.findOne({ where: { channelId: i.id } })) ?? this.channels.create({ channelId: i.id, leaseUntil: null });
    Object.assign(row, {
      title: i.title,
      handle: i.handle,
      avatarUrl: i.avatarUrl,
      subscribers: i.subscribers === null ? null : String(i.subscribers),
      checkedAt: new Date(),
    });
    return this.channels.save(row);
  }

  async add(guildId: string, input: unknown, discordChannelId: string | null = null): Promise<{ link: YouTubeLink; channel: YouTubeChannel }> {
    if (!this.api.configured()) throw new BadRequestException('YouTube is not available yet.');
    const ref = parseChannel(input);
    if (!ref) throw new BadRequestException('Paste a channel link or its @handle, for example youtube.com/@name.');
    const premium = await this.premium.isPremium(guildId);
    const max = limitsFor(premium).youtubeChannels;
    if ((await this.links.count({ where: { guildId } })) >= max) {
      throw new BadRequestException(
        premium
          ? `Up to ${max} YouTube channels per server.`
          : premiumRequired(`The free plan follows ${max} YouTube channels. Premium allows up to ${PREMIUM_LIMITS.youtubeChannels}.`, { limit: max }),
      );
    }
    const info = await this.api.findChannel(ref).catch((e: Error) => {
      this.logger.warn(e.message);
      throw new BadRequestException('YouTube did not answer. Try again in a few minutes.');
    });
    if (!info) throw new BadRequestException('YouTube has no such channel. Check the @handle.');
    if (await this.links.findOne({ where: { guildId, channelId: info.id } })) throw new BadRequestException(`${info.title} is already on the list.`);
    const channel = await this.saveChannel(info);
    const link = await this.links.save(
      this.links.create({
        guildId,
        channelId: info.id,
        since: new Date(),
        discordChannelId,
        subMilestone: String(reachedMilestone(info.subscribers ?? 0, SUB_STEPS)),
      }),
    );
    if (!channel.leaseUntil || channel.leaseUntil.getTime() < Date.now())
      void this.api.hub('subscribe', info.id).catch((e: Error) => this.logger.warn(`YouTube ${info.title}: ${e.message}`));
    return { link, channel };
  }

  /** Stop following. When no server follows the channel any more, everything about it is deleted. */
  async remove(guildId: string, linkId: string): Promise<void> {
    const link = await this.links.findOne({ where: { id: linkId, guildId } });
    if (!link) return;
    await this.links.delete({ id: link.id });
    for (const p of await this.posts.find({ where: { guildId, sourceId: link.channelId } })) await this.forget(p);
    const guild = this.client.guilds.cache.get(guildId);
    if (guild && !(await this.links.count({ where: { guildId } }))) {
      const s = await this.settings(guildId);
      if (s.counterEnabled) await this.save(guild, { counterEnabled: false }).catch((e: Error) => this.logger.warn(`YouTube counter ${guildId}: ${e.message}`));
    }
    if (await this.links.count({ where: { channelId: link.channelId } })) return;
    await this.api.hub('unsubscribe', link.channelId).catch(() => null);
    await this.videos.delete({ channelId: link.channelId });
    await this.channels.delete({ channelId: link.channelId });
  }

  /** Drops our record of a message together with its bells and a not-yet-started server event. */
  async forget(p: YouTubePost): Promise<void> {
    await this.bells.delete({ postId: p.id });
    await this.closeEvent(p, 'cancel');
    await this.posts.delete({ id: p.id });
  }

  // ── Settings ────────────────────────────────────────────

  async settings(guildId: string): Promise<YouTubeSettings> {
    return (
      (await this.settingsRepo.findOne({ where: { guildId } })) ??
      this.settingsRepo.create({
        guildId,
        enabled: true,
        channelId: null,
        liveChannelId: null,
        ping: 'none',
        pingRoleId: null,
        videos: true,
        shorts: false,
        streams: true,
        premieres: true,
        upcoming: true,
        videoTemplate: null,
        liveTemplate: null,
        look: 'card',
        pulse: true,
        milestones: true,
        events: false,
        counterEnabled: false,
        counterChannelId: null,
        counterFormat: null,
        lastError: null,
      })
    );
  }

  async save(guild: Guild, b: Record<string, unknown>): Promise<YouTubeSettings> {
    const s = await this.settings(guild.id);
    const was = { ...s };
    const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
    const channel = (v: unknown): string | null => {
      const id = snowflake(v);
      return id && guild.channels.cache.has(id) ? id : null;
    };
    for (const k of ['enabled', 'videos', 'shorts', 'streams', 'premieres', 'upcoming', 'pulse', 'milestones', 'events', 'counterEnabled'] as const)
      if (typeof b[k] === 'boolean') s[k] = b[k];
    if ('channelId' in b) {
      s.channelId = channel(b.channelId);
      s.lastError = null;
    }
    if ('liveChannelId' in b) s.liveChannelId = channel(b.liveChannelId);
    if (typeof b.ping === 'string' && ['none', 'here', 'everyone', 'role'].includes(b.ping)) s.ping = b.ping;
    if ('pingRoleId' in b) s.pingRoleId = snowflake(b.pingRoleId);
    if ('videoTemplate' in b) s.videoTemplate = text(b.videoTemplate, 1500);
    if ('liveTemplate' in b) s.liveTemplate = text(b.liveTemplate, 1500);
    if (b.look === 'card' || b.look === 'text') s.look = b.look;
    if ('counterFormat' in b) s.counterFormat = text(b.counterFormat, 80);
    if (s.counterFormat && !s.counterFormat.includes('{count}'))
      throw new BadRequestException('The counter name needs {count}, the bot puts the number there.');

    if (s.counterEnabled && !(s.counterChannelId && guild.channels.cache.has(s.counterChannelId))) s.counterChannelId = await this.createCounter(guild, s);
    if (!s.counterEnabled && was.counterEnabled && s.counterChannelId) {
      await guild.channels.cache
        .get(s.counterChannelId)
        ?.delete('YouTube counter switched off')
        .catch(() => null);
      s.counterChannelId = null;
    }
    const saved = await this.settingsRepo.save(s);
    // A kind that was just switched on starts from now instead of dumping what was missed.
    const on = (['enabled', 'videos', 'shorts', 'streams', 'premieres'] as const).some((k) => saved[k] && !was[k]);
    if (on) await this.links.update({ guildId: guild.id }, { since: new Date() });
    return saved;
  }

  async setLinkChannel(guild: Guild, linkId: string, discordChannelId: unknown): Promise<void> {
    const id = snowflake(discordChannelId);
    await this.links.update({ id: linkId, guildId: guild.id }, { discordChannelId: id && guild.channels.cache.has(id) ? id : null });
  }

  private async counterName(guildId: string, s: YouTubeSettings): Promise<string | null> {
    const [link] = await this.guildLinks(guildId);
    const ch = link ? await this.channels.findOne({ where: { channelId: link.channelId } }) : null;
    return ch && ch.subscribers !== null ? (s.counterFormat ?? DEFAULT_YT_COUNTER).replace(/\{count\}/g, compact(Number(ch.subscribers))).slice(0, 100) : null;
  }
  private async createCounter(guild: Guild, s: YouTubeSettings): Promise<string> {
    const name = await this.counterName(guild.id, s);
    if (!name) throw new BadRequestException('Add a YouTube channel first. If it is added, its owner hides the subscriber count.');
    try {
      const ch = await guild.channels.create({
        name,
        type: ChannelType.GuildVoice,
        permissionOverwrites: [{ id: guild.roles.everyone.id, deny: [PermissionFlagsBits.Connect] }],
        reason: 'YouTube subscriber counter',
      });
      return ch.id;
    } catch (e) {
      throw new BadRequestException(`Could not create the counter channel: ${(e as Error).message}. The bot needs "Manage Channels".`);
    }
  }
  async updateCounter(guild: Guild): Promise<void> {
    const s = await this.settings(guild.id);
    if (!s.enabled || !s.counterEnabled || !s.counterChannelId) return;
    const ch = guild.channels.cache.get(s.counterChannelId);
    if (!ch) {
      await this.settingsRepo.update({ guildId: guild.id }, { counterEnabled: false, counterChannelId: null });
      return;
    }
    const name = await this.counterName(guild.id, s);
    if (name && ch.name !== name) await ch.setName(name).catch((e: Error) => this.logger.warn(`YouTube counter ${guild.id}: ${e.message}`));
  }

  // ── Messages ────────────────────────────────────────────

  async style(guildId: string): Promise<RankCardStyle> {
    const s = await this.leveling.peekSettings(guildId).catch(() => null);
    return (s ?? DEFAULT_CARD_STYLE) as RankCardStyle;
  }
  watchUrl(v: Pick<YouTubeVideo, 'videoId' | 'kind'>): string {
    return v.kind === 'short' ? `https://www.youtube.com/shorts/${v.videoId}` : `https://www.youtube.com/watch?v=${v.videoId}`;
  }
  cardData(ch: Pick<YouTubeChannel, 'title' | 'handle' | 'avatarUrl'>, v: YouTubeVideo): YtCardData {
    return {
      kind: v.kind,
      state: v.state,
      creator: ch.title,
      handle: ch.handle,
      avatarUrl: ch.avatarUrl,
      title: v.title,
      thumbUrl: v.thumbUrl,
      duration: v.duration,
      startsAt: v.startsAt,
      endedAt: v.endedAt,
      views: Number(v.views),
      likes: v.likes === null ? null : Number(v.likes),
      comments: v.comments === null ? null : Number(v.comments),
      viewers: v.viewers,
    };
  }

  /** Text, card and buttons for the video's current state. */
  async message(guildId: string, s: YouTubeSettings, ch: YouTubeChannel, v: YouTubeVideo, postId: string | null, ping = true): Promise<MessageCreateOptions> {
    const url = this.watchUrl(v);
    const card = s.look !== 'text';
    const vars = {
      ping: ping ? pingText(s.ping, s.pingRoleId) : '',
      creator: defuse(ch.title),
      title: defuse(v.title),
      link: card ? `<${url}>` : url,
    };
    const over = v.state === 'done' && v.kind === 'stream';
    let tpl: string;
    if (v.state === 'upcoming') {
      const t = Math.floor((v.startsAt?.getTime() ?? Date.now()) / 1000);
      tpl = `📅 **{creator}** ${v.kind === 'premiere' ? 'premieres a video' : 'goes live'} on YouTube <t:${t}:R>, <t:${t}:f>\n{title}`;
    } else if (v.state === 'live')
      tpl = s.liveTemplate ?? (v.kind === 'premiere' ? '{ping} 🍿 **{creator}** is premiering a video on YouTube!' : DEFAULT_LIVE_TEMPLATE);
    else if (over) {
      const len = v.startsAt && v.endedAt ? v.endedAt.getTime() - v.startsAt.getTime() : 0;
      tpl = `⚫ **{creator}** was live on YouTube${len > 0 ? ` for ${spanText(len)}` : ''}. Missed it? The replay is below.`;
    } else tpl = s.videoTemplate ?? DEFAULT_VIDEO_TEMPLATE;
    let content = fillTemplate(tpl, vars) || '\u200b';
    if (!card && !tpl.includes('{link}')) content += `\n${url}`;

    const row = new ActionRowBuilder<ButtonBuilder>();
    if (v.state === 'upcoming' && postId) {
      const n = await this.bells.count({ where: { postId } });
      row.addComponents(this.bellButton(postId, n));
    }
    const label = v.state === 'upcoming' ? 'Open on YouTube' : v.state === 'live' ? 'Watch LIVE' : over ? 'Watch the replay' : 'Watch on YouTube';
    row.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(url).setLabel(label));
    const files = card ? [new AttachmentBuilder(await renderYtCard(this.cardData(ch, v), await this.style(guildId)), { name: 'youtube.png' })] : [];
    return { content, files, components: [row as never] };
  }
  bellButton(postId: string, n: number): ButtonBuilder {
    return new ButtonBuilder()
      .setCustomId(`${YT_BELL}/${postId}`)
      .setStyle(ButtonStyle.Primary)
      .setLabel(n ? `🔔 Remind me · ${n}` : '🔔 Remind me');
  }

  /** What the message shows; an edit happens only when this changes. */
  drawnKey(ch: YouTubeChannel, v: YouTubeVideo): string {
    const c = (x: string | null): string => (x === null ? '-' : compact(Number(x)));
    const base = `${v.state}|${v.kind}|${ch.title}|${v.title}`;
    if (v.state === 'upcoming') return `${base}|${v.startsAt?.getTime() ?? 0}|${v.duration}`.slice(0, 400);
    if (v.state === 'live') return `${base}|${compact(v.viewers)}|${c(v.likes)}`.slice(0, 400);
    return `${base}|${c(v.views)}|${c(v.likes)}|${c(v.comments)}|${v.duration}`.slice(0, 400);
  }

  textChannel(guild: Guild, id: string | null): TextChannel | null {
    const ch = id ? guild.channels.cache.get(id) : null;
    return ch?.isTextBased() ? (ch as TextChannel) : null;
  }
  async send(guild: Guild, channelId: string, msg: MessageCreateOptions): Promise<string | null> {
    const ch = this.textChannel(guild, channelId);
    if (!ch) throw new Error('the channel no longer exists');
    return (await this.personalization.sendBotMessage(guild, ch, msg)).messageId ?? null;
  }
  async edit(guild: Guild, channelId: string, messageId: string, msg: MessageCreateOptions): Promise<'ok' | 'gone' | 'failed'> {
    const ch = this.textChannel(guild, channelId);
    return ch
      ? this.personalization.editBotMessage(guild, ch, messageId, {
          content: msg.content,
          files: msg.files,
          components: msg.components as never,
          attachments: [],
        })
      : 'gone';
  }
  async unsend(guild: Guild, channelId: string, messageId: string): Promise<void> {
    const ch = this.textChannel(guild, channelId);
    if (ch) await this.personalization.deleteBotMessage(guild, ch, messageId);
  }

  milestoneCard(guildId: string, kind: 'views' | 'subscribers', value: number, ch: YouTubeChannel, v: YouTubeVideo | null): Promise<Buffer> {
    return this.style(guildId).then((st) =>
      renderYtMilestone(
        { kind, value, creator: ch.title, handle: ch.handle, avatarUrl: ch.avatarUrl, title: v?.title ?? '', thumbUrl: v?.thumbUrl ?? null },
        st,
      ),
    );
  }

  // ── Discord server events ───────────────────────────────

  async openEvent(guild: Guild, ch: YouTubeChannel, v: YouTubeVideo, p: YouTubePost): Promise<string | null> {
    const start = v.startsAt;
    if (!start || start.getTime() < Date.now() + 60_000) return p.eventId;
    const body = {
      name: v.title.slice(0, 100) || `${ch.title} on YouTube`,
      description: `${ch.title} on YouTube`.slice(0, 1000),
      scheduledStartTime: start,
      scheduledEndTime: new Date(start.getTime() + (v.duration ? v.duration * 1000 : 2 * 3_600_000)),
    };
    try {
      if (p.eventId) {
        const ev = await guild.scheduledEvents.fetch(p.eventId).catch(() => null);
        if (ev) await ev.edit(body);
        return ev ? p.eventId : null; // deleted by hand in Discord: do not bring it back
      }
      const ev = await guild.scheduledEvents.create({
        ...body,
        privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
        entityType: GuildScheduledEventEntityType.External,
        entityMetadata: { location: this.watchUrl(v) },
        ...(v.thumbUrl ? { image: v.thumbUrl } : {}),
      });
      return ev.id;
    } catch (e) {
      this.logger.warn(`YouTube event ${guild.id}: ${(e as Error).message}`);
      return p.eventId;
    }
  }
  async closeEvent(p: YouTubePost, how: 'start' | 'finish' | 'cancel'): Promise<void> {
    const guild = p.eventId ? this.client.guilds.cache.get(p.guildId) : null;
    if (!guild || !p.eventId) return;
    const ev = await guild.scheduledEvents.fetch(p.eventId).catch(() => null);
    if (!ev) return;
    try {
      if (how === 'start' && ev.status === GuildScheduledEventStatus.Scheduled) await ev.setStatus(GuildScheduledEventStatus.Active);
      else if (how === 'finish' && ev.status === GuildScheduledEventStatus.Active) await ev.setStatus(GuildScheduledEventStatus.Completed);
      else if (how === 'cancel' && ev.status === GuildScheduledEventStatus.Scheduled) await ev.delete();
    } catch (e) {
      this.logger.warn(`YouTube event ${p.guildId}: ${(e as Error).message}`);
    }
  }

  // ── Bell ────────────────────────────────────────────────

  async toggleBell(postId: string, guildId: string, userId: string): Promise<{ on: boolean; count: number; startsAt: Date | null; url: string } | null> {
    const p = await this.posts.findOne({ where: { id: postId, guildId, state: 'upcoming' } });
    if (!p) return null;
    const r = await this.bells.delete({ postId, userId });
    if (!r.affected) await this.bells.upsert({ postId, userId }, ['postId', 'userId']);
    const v = await this.videos.findOne({ where: { videoId: p.videoId } });
    return {
      on: !r.affected,
      count: await this.bells.count({ where: { postId } }),
      startsAt: v?.startsAt ?? null,
      url: this.watchUrl(v ?? { videoId: p.videoId, kind: 'stream' }),
    };
  }

  // ── Dashboard helpers ───────────────────────────────────

  private sample(kind: YtPreview): YouTubeVideo {
    const now = Date.now();
    const base = {
      videoId: 'dQw4w9WgXcQ',
      channelId: '',
      kind: 'video',
      state: 'done',
      title: 'Your video title shows up here',
      thumbUrl: null,
      duration: 1122,
      publishedAt: new Date(now),
      startsAt: null,
      endedAt: null,
      views: '12840',
      likes: '2310',
      comments: '148',
      viewers: 0,
      checkedAt: new Date(now),
    } as YouTubeVideo;
    const start = new Date(Math.ceil(now / 3_600_000) * 3_600_000 + 86_400_000);
    if (kind === 'short') return { ...base, kind: 'short', title: 'Your Short shows up here', duration: 34 };
    if (kind === 'upcoming') return { ...base, kind: 'stream', state: 'upcoming', title: 'Your next stream', duration: 0, startsAt: start };
    if (kind === 'live') return { ...base, kind: 'stream', state: 'live', title: 'Your stream title', viewers: 1204, startsAt: new Date(now - 50 * 60_000) };
    if (kind === 'ended')
      return { ...base, kind: 'stream', title: 'Your stream title', startsAt: new Date(now - 4 * 3_600_000), endedAt: new Date(now - 48 * 60_000) };
    return base;
  }

  /** PNG for the dashboard: the first channel's name and newest matching video when there is one, marked sample otherwise. */
  async preview(guildId: string, kind: YtPreview): Promise<{ png: Buffer; sample: boolean }> {
    const [link] = await this.guildLinks(guildId);
    const found = link ? await this.channels.findOne({ where: { channelId: link.channelId } }) : null;
    const ch = found ?? ({ title: 'Your channel', handle: '@yourname', avatarUrl: null } as YouTubeChannel);
    let real: YouTubeVideo | null = null;
    if (found && kind !== 'subscribers') {
      const where =
        kind === 'upcoming' || kind === 'live'
          ? { state: kind }
          : kind === 'ended'
            ? { state: 'done' as const, kind: 'stream' as const }
            : { state: 'done' as const, kind: kind === 'short' ? ('short' as const) : ('video' as const) };
      real = await this.videos.findOne({ where: { channelId: found.channelId, ...where }, order: { publishedAt: 'DESC' } });
    }
    const v = real ?? this.sample(kind);
    const png =
      kind === 'views'
        ? await this.milestoneCard(guildId, 'views', 100_000, ch, v)
        : kind === 'subscribers'
          ? await this.milestoneCard(guildId, 'subscribers', 10_000, ch, null)
          : await renderYtCard(this.cardData(ch, v), await this.style(guildId));
    return { png, sample: !real || kind === 'views' };
  }

  /** Sends the newest known video (or a sample) to the chosen channel, without mentioning anyone. */
  async test(guild: Guild): Promise<void> {
    const s = await this.settings(guild.id);
    if (!s.channelId) throw new BadRequestException('Pick a channel and save first.');
    const [link] = await this.guildLinks(guild.id);
    const ch = link ? await this.channels.findOne({ where: { channelId: link.channelId } }) : null;
    if (!ch) throw new BadRequestException('Add a YouTube channel first.');
    let v = await this.videos.findOne({ where: { channelId: ch.channelId, state: 'done' }, order: { publishedAt: 'DESC' } });
    if (!v) {
      const [id] = await this.api.feed(ch.channelId).catch(() => [] as string[]);
      const [i] = id ? await this.api.videos([id]).catch(() => []) : [];
      if (!i) throw new BadRequestException('This channel has no public videos yet.');
      v = {
        videoId: i.id,
        channelId: ch.channelId,
        kind: 'video',
        state: 'done',
        title: i.title,
        thumbUrl: i.thumbUrl,
        duration: i.duration,
        publishedAt: i.publishedAt,
        startsAt: null,
        endedAt: null,
        views: String(i.views),
        likes: i.likes === null ? null : String(i.likes),
        comments: i.comments === null ? null : String(i.comments),
        viewers: 0,
        checkedAt: new Date(),
      };
    }
    try {
      const m = await this.message(guild.id, s, ch, v, null, false);
      await this.send(guild, s.channelId, { ...m, content: `🧪 Test\n${m.content ?? ''}`.trim().slice(0, 2000) });
    } catch (e) {
      throw new BadRequestException(`Discord refused the message: ${(e as Error).message}`);
    }
  }
}
