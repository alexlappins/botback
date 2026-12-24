import { reportDelivery } from '../common/delivery-events';
import { SecurityBridge } from '../common/security-bridge.service';
import { TwitchEventDispatcher } from './twitch-event-dispatcher.service';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  type ColorResolvable,
  type Guild,
  type GuildTextBasedChannel,
} from 'discord.js';
import { Repository } from 'typeorm';

import {
  StreamSubscription,
  type EmbedConfig,
} from './entities/stream-subscription.entity';
import { BotPersonalizationService } from '../personalization/bot-personalization.service';
import { PremiumService } from '../premium/premium.service';
import { FREE_LIMITS } from '../premium/plan-limits';
import { TwitchHelixService, type TwitchStream, type TwitchUser } from './twitch-helix.service';
import { LogEvent } from '../logs/entities/log-event.entity';
import { buttonsToRow, validateTemplateButtons } from '../guild-data/template-buttons';
import { LevelingService } from '../leveling/leveling.service';
import { DEFAULT_CARD_STYLE, renderLiveCard } from './live-card-renderer';

export interface StreamOnlineEvent {
  broadcasterUserId: string;
  broadcasterUserLogin: string;
  broadcasterUserName: string;
  streamId: string;
  streamType: string;
  startedAt: string;
}

export interface StreamOfflineEvent {
  broadcasterUserId: string;
}

const TWITCH_PURPLE = '#9146FF';

/** Discord 50001 Missing Access / 50013 Missing Permissions. */
function isPermError(e: unknown): boolean {
  const code = (e as { code?: unknown })?.code;
  return (
    code === 50001 ||
    code === 50013 ||
    /Missing (Permissions|Access)/i.test((e as Error)?.message ?? '')
  );
}
const DISCORD_TITLE_MAX = 256;
const DISCORD_DESCRIPTION_MAX = 4096;
const DISCORD_FIELD_VALUE_MAX = 1024;

/**
 * Renders the Discord embed and ships it to the channel(s) listening for a
 * particular broadcaster. Also owns the per-(stream_subscription) dedup and
 * the offline state reset.
 *
 * Multiple guilds may track the same streamer → we fan out to all of them.
 */
@Injectable()
export class StreamNotificationsService {
  private readonly logger = new Logger(StreamNotificationsService.name);
  /** guildId/channelId → last time the owner was told the live post failed (max once per 24 h). */
  private readonly ownerWarnedAt = new Map<string, number>();

  constructor(
    @Inject(Client) private readonly discord: Client,
    @InjectRepository(StreamSubscription)
    private readonly streamRepo: Repository<StreamSubscription>,
    @InjectRepository(LogEvent)
    private readonly logEventRepo: Repository<LogEvent>,
    private readonly helix: TwitchHelixService,
    private readonly premium: PremiumService,
    private readonly personalization: BotPersonalizationService,
      private readonly securityBridge: SecurityBridge,
    private readonly dispatcher: TwitchEventDispatcher,
    private readonly leveling: LevelingService,
  ) {
    // Existing live notifications keep working through the new dispatcher
    // (TZ-A §0.1) — same payload mapping as the old direct calls.
    this.dispatcher.on('stream.online', (event) =>
      this.onStreamOnline({
        broadcasterUserId: String(event.broadcaster_user_id ?? ''),
        broadcasterUserLogin: String(event.broadcaster_user_login ?? ''),
        broadcasterUserName: String(event.broadcaster_user_name ?? ''),
        streamId: String(event.id ?? ''),
        streamType: String(event.type ?? 'live'),
        startedAt: String(event.started_at ?? new Date().toISOString()),
      }),
    );
    this.dispatcher.on('stream.offline', (event) =>
      this.onStreamOffline({ broadcasterUserId: String(event.broadcaster_user_id ?? '') }),
    );
}

  /**
   * Free guilds keep the 3 oldest tracked channels active (plan-limits.ts). Extra channels stay in
   * the DB but stop notifying until premium is (re)activated. Nothing is
   * deleted; everything resumes automatically on renewal.
   */
  private async isSubActiveForPlan(sub: StreamSubscription): Promise<boolean> {
    if (await this.premium.isPremium(sub.guildId)) return true;
    const first = await this.streamRepo.find({
      where: { guildId: sub.guildId, platform: 'twitch' },
      order: { createdAt: 'ASC' },
      take: FREE_LIMITS.twitchChannels,
    });
    return !first.length || first.some((f) => f.id === sub.id);
  }

  async onStreamOnline(event: StreamOnlineEvent): Promise<void> {
    const subs = await this.streamRepo.find({
      where: { platform: 'twitch', platformUserId: event.broadcasterUserId, enabled: true },
    });
    if (!subs.length) {
      // We're getting events for a broadcaster nobody tracks any more — log
      // and let the bootstrap reconciliation drop the subscription.
      this.logger.debug(`stream.online for untracked broadcaster ${event.broadcasterUserId}`);
      return;
    }

    // Pull live stream details once for all guilds tracking this streamer.
    const [stream] = await this.helix.getStreamsByUserIds([event.broadcasterUserId]);
    const [user] = await this.helix.getUsersByLogin([event.broadcasterUserLogin]);

    for (const sub of subs) {
      // Idempotency: Twitch sometimes redelivers stream.online, and a bot
      // restart can replay the same event when we re-subscribe.
      if (sub.currentStreamId === event.streamId) {
        this.logger.debug(
          `Already notified for stream ${event.streamId} in guild ${sub.guildId}`,
        );
        continue;
      }
      // Free plan: only the first-added channel notifies (TZ v2.1 §7.4).
      if (!(await this.isSubActiveForPlan(sub))) {
        this.logger.debug(
          `Skipping notification for ${sub.platformUsername} in ${sub.guildId} — beyond free plan limit`,
        );
        continue;
      }
      try {
        await this.sendNotification(sub, event, stream ?? null, user ?? null);
        sub.isLive = true;
        sub.currentStreamId = event.streamId;
        sub.currentStreamStartedAt = new Date(event.startedAt);
        sub.lastNotifiedAt = new Date();
        await this.streamRepo.save(sub);
        // Security §8: Stream Shield reacts to tracked streams going live.
        void this.securityBridge
          .onStreamOnline?.(sub.guildId, sub.id, sub.platformUsername, stream?.title ?? null)
          .catch(() => null);
        for (const l of this.securityBridge.streamListeners) {
          void Promise.resolve()
            .then(() => l.online?.(sub.guildId, sub.id, sub.platformUsername, { title: stream?.title, game: stream?.game_name }))
            .catch(() => null);
        }
        void this.recordFeedEvent(sub.guildId, 'stream_online', {
          userTag: sub.platformUsername,
          game: stream?.game_name ?? null,
          title: stream?.title ?? null,
        });
      } catch (e) {
        this.logger.warn(
          `Failed to send Twitch notification for ${sub.platformUsername} in ${sub.guildId}: ${(e as Error).message}`,
        );
      }
    }
  }

  async onStreamOffline(event: StreamOfflineEvent): Promise<void> {
    const subs = await this.streamRepo.find({
      where: { platform: 'twitch', platformUserId: event.broadcasterUserId },
    });
    for (const sub of subs) {
      const duration = sub.currentStreamStartedAt
        ? formatDuration(Date.now() - sub.currentStreamStartedAt.getTime())
        : null;

      sub.isLive = false;
      sub.currentStreamId = null;
      sub.currentStreamStartedAt = null;
      await this.streamRepo.save(sub);

      void this.securityBridge
        .onStreamOffline?.(sub.guildId, sub.id, sub.platformUsername)
        .catch(() => null);
      for (const l of this.securityBridge.streamListeners) {
        void Promise.resolve()
          .then(() => l.offline?.(sub.guildId, sub.id, sub.platformUsername))
          .catch(() => null);
      }
      void this.recordFeedEvent(sub.guildId, 'stream_offline', {
        userTag: sub.platformUsername,
        duration,
      });

      // Offline notice — Premium only, opt-in per tracked channel.
      if (sub.offlineEnabled && (await this.isSubActiveForPlan(sub))) {
        await this.sendOfflineNotice(sub, duration).catch((e: Error) =>
          this.logger.warn(`offline notice for ${sub.guildId}: ${e.message}`),
        );
      }
    }
  }

  private async sendOfflineNotice(sub: StreamSubscription, duration: string | null): Promise<void> {
    if (!(await this.premium.isPremium(sub.guildId))) return;
    const guild = this.discord.guilds.cache.get(sub.guildId);
    const channel = guild?.channels.cache.get(sub.discordChannelId);
    if (!guild || !channel?.isTextBased()) return;

    const tpl = sub.offlineTemplate?.trim() || '{streamer} has ended the stream.';
    const content = renderTemplate(tpl, {
      streamer: sub.platformUsername,
      duration: duration ?? '',
      url: `https://twitch.tv/${sub.platformUsername}`,
    });
    if (!content.trim()) return;
    await this.personalization.sendBotMessage(guild, channel as never, { content });
  }

  /** Dashboard Overview feed row (правки §5). Never blocks delivery. */
  private async recordFeedEvent(
    guildId: string,
    kind: 'stream_online' | 'stream_offline',
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.logEventRepo
      .save(this.logEventRepo.create({ guildId, type: 'stream', kind, payload }))
      .catch(() => null);
  }

  /**
   * Fire the real notification path for one row with the streamer's current
   * (or a synthetic) stream. Proves the Discord half end-to-end: channel,
   * permissions, personalization, format — independent of Twitch delivery.
   */
  async sendTest(sub: StreamSubscription): Promise<{ ok: true; live: boolean }> {
    const [stream] = await this.helix.getStreamsByUserIds([sub.platformUserId]).catch(() => []);
    const [user] = await this.helix.getUsersByLogin([sub.platformUsername.toLowerCase()]).catch(() => []);
    const event: StreamOnlineEvent = {
      broadcasterUserId: sub.platformUserId,
      broadcasterUserLogin: sub.platformUsername.toLowerCase(),
      broadcasterUserName: sub.platformUsername,
      streamId: `test-${Date.now()}`,
      streamType: 'live',
      startedAt: stream?.started_at ?? new Date().toISOString(),
    };
    // Rethrow so the dashboard shows the exact failure instead of a green tick.
    await this.sendNotification(
      sub,
      event,
      stream ??
        ({
          id: event.streamId,
          user_id: sub.platformUserId,
          user_login: event.broadcasterUserLogin,
          user_name: sub.platformUsername,
          game_name: 'Test stream',
          title: '🧪 Test notification — this is how a live alert will look',
          viewer_count: 0,
          started_at: event.startedAt,
          thumbnail_url: '',
        } as unknown as TwitchStream),
      user ?? null,
    );
    return { ok: true, live: Boolean(stream) };
  }

  // ── Embed render + send ──────────────────────────────────

  private async sendNotification(
    sub: StreamSubscription,
    event: StreamOnlineEvent,
    stream: TwitchStream | null,
    user: TwitchUser | null,
  ): Promise<void> {
    const guild = this.discord.guilds.cache.get(sub.guildId);
    if (!guild) {
      this.logger.warn(`Guild ${sub.guildId} not cached, skipping notification`);
      return;
    }
    const channel = guild.channels.cache.get(sub.discordChannelId);
    if (!channel || !channel.isTextBased()) {
      this.logger.warn(`Channel ${sub.discordChannelId} unusable in ${sub.guildId}`);
      void this.warnOwner(guild, sub, 'channel');
      return;
    }

    const vars = this.buildVariables(event, stream, user);
    const isPremium = await this.premium.isPremium(sub.guildId);
    // Embed customisation is Premium (правки §1). Settings stay in the DB, so a
    // renewal restores the admin's design without re-entering it.
    const cfg = isPremium ? (sub.embedConfig ?? {}) : {};
    const content = renderTemplate(sub.contentTemplate ?? cfg.contentTemplate ?? '', vars);
    // Custom variations are Premium; free guilds always get the default embed.
    const format = isPremium ? (sub.format ?? 'embed') : 'embed';

    // ── Image / GIF variation: just the picture, nothing else (правки §8) ──
    if (format === 'image' && sub.imageUrl) {
      await this.sendImageOnly(guild, channel, sub.imageUrl);
      return;
    }

    const rows: ActionRowBuilder<ButtonBuilder>[] = [];
    const linkRow = this.buildButtonRow(sub, vars, isPremium);
    if (linkRow) rows.push(linkRow);

    // ── Text variation: plain message, no embed ──
    if (format === 'text') {
      if (!content.trim() && !rows.length) return;
      await this.personalization
        .sendBotMessage(guild, channel as never, {
          content: content || undefined,
          components: rows.length ? rows : undefined,
        })
        .catch((e: Error) => {
          this.logger.warn(`send for ${sub.guildId}: ${e.message}`);
          if (isPermError(e)) void this.warnOwner(guild, sub, 'perms');
        });
      return;
    }

    // ── Embed variation: full editor payload on Premium, legacy config otherwise ──
    let embed: EmbedBuilder;
    let defaultButton: ButtonBuilder | null = null;
    const customEmbed = Boolean(isPremium && sub.embedJson && Object.keys(sub.embedJson).length);
    if (isPremium && sub.embedJson && Object.keys(sub.embedJson).length) {
      embed = new EmbedBuilder(
        substituteVars(sub.embedJson, vars, stream) as never,
      );
    } else {
      const legacy = this.renderEmbed(cfg, vars, user, stream);
      embed = legacy.embed;
      defaultButton = legacy.button;
    }
    // The stock "Watch on Twitch" button only appears when the admin didn't
    // define their own — otherwise we'd push a fourth button onto the row.
    if (!rows.length && defaultButton) {
      rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(defaultButton));
    }

    // ── Card image instead of the stock embed ──
    // Only when the admin has not designed their own embed: a custom editor
    // payload or custom legacy texts/colour keep the embed exactly as before.
    // Any failure (render, upload, permissions) falls through to the embed.
    if (!customEmbed && !hasCustomLegacy(cfg)) {
      try {
        const sent = await this.trySendCard(guild, channel, sub, vars, stream, user, content, rows);
        if (sent) return;
      } catch (e) {
        this.logger.warn(`live card for ${sub.guildId} failed, using embed: ${(e as Error).message}`);
      }
    }

    // If the admin's content text contains a URL we don't want Discord to add
    // its own auto-unfurl preview underneath our hand-rolled embed.
    const contentHasUrl = /\bhttps?:\/\//.test(content);
    // Personalized identity on premium (TZ §8.2), plain bot send otherwise.
    await this.personalization
      .sendBotMessage(guild, channel as never, {
        content: content || undefined,
        embeds: [embed],
        components: rows.length ? rows : undefined,
        flags: contentHasUrl ? MessageFlags.SuppressEmbeds : undefined,
      })
      .catch((e: Error) => {
        // Most common: bot missing Send Messages / Embed Links in this channel.
        reportDelivery(sub.guildId, 'twitch', sub.discordChannelId, e);
        this.logger.warn(`send for ${sub.guildId}/${sub.discordChannelId}: ${e.message}`);
        if (isPermError(e)) void this.warnOwner(guild, sub, 'perms');
      });
  }

  /**
   * The live post failed because of the channel (deleted) or missing bot
   * permissions. Until now only our logs knew — the server kept silently
   * missing every stream. Tell the server owner by DM, at most once per day
   * per channel. Best-effort: closed DMs are simply ignored.
   */
  private async warnOwner(
    guild: Guild,
    sub: StreamSubscription,
    reason: 'perms' | 'channel',
  ): Promise<void> {
    const key = `${guild.id}/${sub.discordChannelId}`;
    const now = Date.now();
    if (now - (this.ownerWarnedAt.get(key) ?? 0) < 24 * 60 * 60 * 1000) return;
    this.ownerWarnedAt.set(key, now);
    try {
      const owner = await guild.fetchOwner();
      const why =
        reason === 'channel'
          ? `the notification channel no longer exists or the bot can't see it`
          : `the bot is missing permissions in <#${sub.discordChannelId}> (it needs View Channel, Send Messages, Embed Links and Attach Files)`;
      await owner.send({
        content:
          `⚠️ **Level UP couldn't post the live notification for ${sub.platformUsername}** on **${guild.name}** — ${why}.\n` +
          `Fix it in the channel settings or pick another channel on the Twitch page of the Level UP dashboard. ` +
          `(You'll get this reminder at most once a day.)`,
      });
    } catch {
      /* owner has DMs closed — nothing else we can do */
    }
  }

  /** Render and post the T2 "stream is live" card. Returns false when it could not be drawn. */
  private async trySendCard(
    guild: Guild,
    channel: unknown,
    sub: StreamSubscription,
    vars: Record<string, string>,
    stream: TwitchStream | null,
    user: TwitchUser | null,
    content: string,
    rows: ActionRowBuilder<ButtonBuilder>[],
  ): Promise<boolean> {
    const me = guild.members.me;
    const perms = me ? (channel as GuildTextBasedChannel).permissionsFor(me) : null;
    if (perms && !perms.has(PermissionFlagsBits.AttachFiles)) return false;

    const style = (await this.leveling.peekSettings(sub.guildId).catch(() => null)) ?? DEFAULT_CARD_STYLE;
    const preview = stream?.thumbnail_url
      ? `${stream.thumbnail_url.replace('{width}', '960').replace('{height}', '540')}?t=${Date.now()}`
      : null;
    const png = await renderLiveCard(
      {
        streamer: vars.streamer,
        login: vars.url.replace('https://twitch.tv/', ''),
        avatarUrl: user?.profile_image_url ?? null,
        title: vars.title,
        game: vars.game,
        viewers: Number(vars.viewers) || 0,
        previewUrl: preview,
      },
      style,
    );
    const contentHasUrl = /\bhttps?:\/\//.test(content);
    await this.personalization.sendBotMessage(guild, channel as never, {
      content: content || undefined,
      files: [new AttachmentBuilder(png, { name: 'live.png' })],
      components: rows.length ? rows : undefined,
      flags: contentHasUrl ? MessageFlags.SuppressEmbeds : undefined,
    });
    return true;
  }

  /**
   * GIFs only animate when they arrive as an attachment — inside embed.image
   * Discord freezes them on the first frame (правки §8). If the upload is
   * rejected (too large for this guild's boost tier) we fall back to posting
   * the bare URL, which Discord unfurls and animates as well.
   */
  private async sendImageOnly(guild: Guild, channel: unknown, url: string): Promise<void> {
    const name = fileNameFor(url);
    try {
      await this.personalization.sendBotMessage(guild, channel as never, {
        files: [new AttachmentBuilder(url, { name })],
      });
    } catch (e) {
      this.logger.warn(`image attachment failed, falling back to URL: ${(e as Error).message}`);
      await this.personalization
        .sendBotMessage(guild, channel as never, { content: url })
        .catch(() => null);
    }
  }

  /** Admin-defined link buttons (max 3, Premium) for text/embed variations. */
  private buildButtonRow(
    sub: StreamSubscription,
    vars: Record<string, string>,
    isPremium: boolean,
  ): ActionRowBuilder<ButtonBuilder> | null {
    if (!isPremium || !sub.buttons?.length) return null;
    try {
      const buttons = validateTemplateButtons(
        sub.buttons.map((b) => ({
          ...b,
          label: renderTemplate(String(b.label ?? ''), vars),
          url: renderTemplate(String(b.url ?? ''), vars),
        })),
      );
      const row = buttonsToRow(buttons);
      if (!row) return null;
      return new ActionRowBuilder<ButtonBuilder>().addComponents(
        ...buttons.map((b) => {
          const btn = new ButtonBuilder()
            .setLabel(b.label.slice(0, 80))
            .setStyle(ButtonStyle.Link)
            .setURL(b.url);
          if (b.emoji) btn.setEmoji(b.emoji);
          return btn;
        }),
      );
    } catch (e) {
      this.logger.warn(`invalid buttons on sub ${sub.id}: ${(e as Error).message}`);
      return null;
    }
  }

  /**
   * Build the variable map fed into title/description/content templates.
   * Fall back to event data when Helix detail fetch fails (e.g. Twitch lag
   * between stream.online and Get Streams returning the row).
   */
  private buildVariables(
    event: StreamOnlineEvent,
    stream: TwitchStream | null,
    user: TwitchUser | null,
  ): Record<string, string> {
    const displayName = stream?.user_name || event.broadcasterUserName || event.broadcasterUserLogin;
    const login = stream?.user_login || event.broadcasterUserLogin;
    return {
      streamer: displayName,
      title: stream?.title ?? '',
      game: stream?.game_name ?? '',
      url: `https://twitch.tv/${login}`,
      viewers: String(stream?.viewer_count ?? 0),
      started_at: stream?.started_at ?? event.startedAt,
    };
    void user; // currently only used for the embed renderer below
  }

  private renderEmbed(
    cfg: EmbedConfig,
    vars: Record<string, string>,
    user: TwitchUser | null,
    stream: TwitchStream | null,
  ): { embed: EmbedBuilder; button: ButtonBuilder | null } {
    const embed = new EmbedBuilder();

    const color = isHex(cfg.color) ? (cfg.color as ColorResolvable) : (TWITCH_PURPLE as ColorResolvable);
    embed.setColor(color);

    const titleTpl = cfg.titleTemplate?.trim() || '{streamer} is live on Twitch!';
    embed.setTitle(truncate(renderTemplate(titleTpl, vars), DISCORD_TITLE_MAX));

    const descTpl = cfg.descriptionTemplate?.trim() || '**{title}**';
    const rendered = renderTemplate(descTpl, vars).trim();
    if (rendered) embed.setDescription(truncate(rendered, DISCORD_DESCRIPTION_MAX));

    embed.setURL(vars.url);

    // Author block = streamer avatar + display name + clickable link.
    if (cfg.showStreamerAvatar !== false && user) {
      embed.setAuthor({
        name: vars.streamer,
        iconURL: user.profile_image_url,
        url: vars.url,
      });
    } else {
      embed.setAuthor({ name: vars.streamer, url: vars.url });
    }

    if (cfg.showGame !== false && vars.game) {
      embed.addFields({
        name: 'Playing',
        value: truncate(vars.game, DISCORD_FIELD_VALUE_MAX),
        inline: true,
      });
    }
    if (vars.viewers && Number(vars.viewers) > 0) {
      embed.addFields({ name: 'Viewers', value: vars.viewers, inline: true });
    }

    // Thumbnail (stream preview) — Twitch templates the URL with literal
    // {width}/{height} placeholders. Substitute and add a cache-buster so
    // Discord doesn't show last week's frame.
    if (cfg.showThumbnail !== false && stream?.thumbnail_url) {
      const url = stream.thumbnail_url
        .replace('{width}', '1280')
        .replace('{height}', '720');
      embed.setImage(`${url}?t=${Date.now()}`);
    }

    embed.setTimestamp(new Date(vars.started_at));
    embed.setFooter({ text: 'Twitch' });

    // Total-budget safety: Discord enforces 6000 chars across the whole embed.
    // EmbedBuilder doesn't pre-validate; if we overflow, drop the description
    // to keep title+fields visible.
    const totalLen =
      (embed.data.title?.length ?? 0) +
      (embed.data.description?.length ?? 0) +
      (embed.data.footer?.text.length ?? 0) +
      (embed.data.author?.name.length ?? 0) +
      (embed.data.fields ?? []).reduce(
        (acc, f) => acc + f.name.length + f.value.length,
        0,
      );
    if (totalLen > 6000 && embed.data.description) {
      embed.setDescription(truncate(embed.data.description, 4096 - (totalLen - 6000) - 1));
    }

    const button = new ButtonBuilder()
      .setLabel((cfg.buttonLabel?.trim() || 'Watch on Twitch').slice(0, 80))
      .setStyle(ButtonStyle.Link)
      .setURL(vars.url);

    return { embed, button };
  }
}

// ── Helpers ────────────────────────────────────────────────

function renderTemplate(tpl: string, vars: Record<string, string>): string {
  if (!tpl) return '';
  return tpl.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? vars[k] : `{${k}}`));
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + '…';
}

/** Walk the stored embed JSON and render {vars} inside every string field. */
function substituteVars(
  embedJson: Record<string, unknown>,
  vars: Record<string, string>,
  stream: TwitchStream | null,
): Record<string, unknown> {
  const thumb = stream?.thumbnail_url
    ? `${stream.thumbnail_url.replace('{width}', '1280').replace('{height}', '720')}?t=${Date.now()}`
    : '';
  const all = { ...vars, thumbnail: thumb };

  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return renderTemplate(value, all);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    }
    return value;
  };
  return walk(embedJson) as Record<string, unknown>;
}

function formatDuration(ms: number): string {
  const totalMinutes = Math.max(1, Math.round(ms / 60_000));
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
}

/** Discord decides animation by extension, so keep the original one. */
function fileNameFor(url: string): string {
  const clean = url.split('?')[0];
  const ext = /\.(gif|png|jpe?g|webp|mp4)$/i.exec(clean)?.[1]?.toLowerCase();
  return `stream.${ext ?? 'png'}`;
}

/** True when the admin changed the legacy embed's texts, colour or toggles. */
function hasCustomLegacy(cfg: EmbedConfig): boolean {
  return Boolean(
    differs(cfg.titleTemplate, '{streamer} is live on Twitch!') ||
      differs(cfg.descriptionTemplate, '**{title}**') ||
      differs(cfg.color, TWITCH_PURPLE) ||
      cfg.showThumbnail === false ||
      cfg.showGame === false ||
      cfg.showStreamerAvatar === false,
  );
}

function differs(value: string | undefined, standard: string): boolean {
  const v = value?.trim();
  return Boolean(v) && v!.toLowerCase() !== standard.toLowerCase();
}

function isHex(v: string | undefined): v is string {
  return typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
}
