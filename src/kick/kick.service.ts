import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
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
import { compact, defuse, fillTemplate, pingText, spanText } from '../tiktok/tiktok.util';
import { KickBell, KickChannel, KickLink, KickPost, KickSettings, KickStream } from './entities/kick.entities';
import { KickApiService, type KickChannelInfo } from './kick-api.service';
import { renderKickLive, renderKickStory } from './kick-cards';
import { cleanGames, gameSpans, parseKick } from './kick.util';

export const DEFAULT_KICK_TEMPLATE = '{ping} 🟢 **{creator}** is live on Kick!';
export const DEFAULT_KICK_COUNTER = '🟢 Kick subs: {count}';
export const KICK_BELL = 'kick-bell';
export type KickPreview = 'live' | 'ended';

const snowflake = (v: unknown): string | null => (typeof v === 'string' && /^\d{5,32}$/.test(v) ? v : null);
type Face = Pick<KickChannel, 'userId' | 'slug' | 'name' | 'avatarUrl'>;

/** Streamers, settings, drawing and sending. The watcher decides when; this class knows how. */
@Injectable()
export class KickService {
  private readonly logger = new Logger(KickService.name);

  constructor(
    @InjectRepository(KickChannel) readonly channels: Repository<KickChannel>,
    @InjectRepository(KickLink) readonly links: Repository<KickLink>,
    @InjectRepository(KickSettings) readonly settingsRepo: Repository<KickSettings>,
    @InjectRepository(KickStream) readonly streams: Repository<KickStream>,
    @InjectRepository(KickPost) readonly posts: Repository<KickPost>,
    @InjectRepository(KickBell) readonly bells: Repository<KickBell>,
    @Inject(Client) readonly client: Client,
    readonly api: KickApiService,
    readonly premium: PremiumService,
    private readonly leveling: LevelingService,
    private readonly personalization: BotPersonalizationService,
  ) {}

  // ── Streamers ───────────────────────────────────────────

  guildLinks(guildId: string): Promise<KickLink[]> {
    return this.links.find({ where: { guildId }, order: { createdAt: 'ASC' } });
  }
  /** Links that post right now: the oldest ones within the plan. The rest stay stored and resume with Premium. */
  async runningLinks(guildId: string, premium: boolean): Promise<KickLink[]> {
    return (await this.guildLinks(guildId)).slice(0, limitsFor(premium).kickChannels);
  }

  async add(guildId: string, input: unknown, discordChannelId: string | null = null): Promise<{ link: KickLink; channel: KickChannel; live: boolean }> {
    if (!this.api.configured()) throw new BadRequestException('Kick is not available yet.');
    const slug = parseKick(input);
    if (!slug) throw new BadRequestException('Paste a channel link or its name, for example kick.com/name.');
    const premium = await this.premium.isPremium(guildId);
    const max = limitsFor(premium).kickChannels;
    if ((await this.links.count({ where: { guildId } })) >= max) {
      throw new BadRequestException(
        premium
          ? `Up to ${max} Kick streamers per server.`
          : premiumRequired(`The free plan follows ${max} Kick streamers. Premium allows up to ${PREMIUM_LIMITS.kickChannels}.`, { limit: max }),
      );
    }
    let info: KickChannelInfo | null;
    let face: { name: string; avatarUrl: string | null } | undefined;
    try {
      info = await this.api.bySlug(slug);
      face = info ? (await this.api.users([info.userId]).catch(() => null))?.get(info.userId) : undefined;
    } catch (e) {
      this.logger.warn((e as Error).message);
      throw new BadRequestException('Kick did not answer. Try again in a few minutes.');
    }
    if (!info) throw new BadRequestException('Kick has no such channel. Check the name.');
    const name = face?.name || info.slug;
    if (await this.links.findOne({ where: { guildId, userId: info.userId } })) throw new BadRequestException(`${name} is already on the list.`);
    const now = new Date();
    const old = await this.channels.findOne({ where: { userId: info.userId } });
    const channel = await this.channels.save(
      this.channels.create({
        ...(old ?? { userId: info.userId, hookId: null }),
        slug: info.slug,
        name,
        avatarUrl: face?.avatarUrl ?? old?.avatarUrl ?? null,
        subscribers: info.subscribers,
        checkedAt: now,
        namedAt: now,
      }),
    );
    const link = await this.links.save(this.links.create({ guildId, userId: info.userId, since: now, discordChannelId, games: [] }));
    if (!channel.hookId) void this.hook(channel);
    return { link, channel, live: info.live };
  }

  /** Asks Kick to tell us about this channel at once. Without it the check once a minute still works. */
  async hook(ch: KickChannel): Promise<void> {
    try {
      const hookId = await this.api.subscribe(ch.userId);
      if (hookId) await this.channels.update({ userId: ch.userId }, { hookId });
    } catch (e) {
      this.logger.warn(`${ch.slug}: ${(e as Error).message}`);
    }
  }

  /** Stop following. When no server follows the streamer any more, everything about them is deleted. */
  async remove(guildId: string, linkId: string): Promise<void> {
    const link = await this.links.findOne({ where: { id: linkId, guildId } });
    if (!link) return;
    await this.links.delete({ id: link.id });
    await this.posts.delete({ guildId, userId: link.userId });
    await this.bells.delete({ guildId, userId: link.userId });
    const guild = this.client.guilds.cache.get(guildId);
    if (guild && !(await this.links.count({ where: { guildId } }))) {
      const s = await this.settings(guildId);
      if (s.counterEnabled) await this.save(guild, { counterEnabled: false }).catch((e: Error) => this.logger.warn(`Kick counter ${guildId}: ${e.message}`));
    }
    if (await this.links.count({ where: { userId: link.userId } })) return;
    const ch = await this.channels.findOne({ where: { userId: link.userId } });
    if (ch?.hookId) await this.api.unsubscribe(ch.hookId).catch((e: Error) => this.logger.warn(`${ch.slug}: ${e.message}`));
    await this.streams.delete({ userId: link.userId });
    await this.channels.delete({ userId: link.userId });
  }

  async editLink(guild: Guild, linkId: string, b: { discordChannelId?: unknown; games?: unknown }): Promise<void> {
    const patch: Partial<KickLink> = {};
    if ('discordChannelId' in b) {
      const id = snowflake(b.discordChannelId);
      patch.discordChannelId = id && guild.channels.cache.has(id) ? id : null;
    }
    if ('games' in b) {
      patch.games = cleanGames(b.games);
      if (patch.games.length && !(await this.premium.isPremium(guild.id)))
        throw new BadRequestException(premiumRequired('Announcing only chosen games is part of Premium.'));
    }
    if (Object.keys(patch).length) await this.links.update({ id: linkId, guildId: guild.id }, patch);
  }

  // ── Settings ────────────────────────────────────────────

  async settings(guildId: string): Promise<KickSettings> {
    return (
      (await this.settingsRepo.findOne({ where: { guildId } })) ??
      this.settingsRepo.create({
        guildId,
        enabled: true,
        channelId: null,
        ping: 'none',
        pingRoleId: null,
        template: null,
        look: 'card',
        pulse: true,
        story: true,
        bell: true,
        counterEnabled: false,
        counterChannelId: null,
        counterFormat: null,
        lastError: null,
      })
    );
  }

  async save(guild: Guild, b: Record<string, unknown>): Promise<KickSettings> {
    const s = await this.settings(guild.id);
    const was = { ...s };
    const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
    for (const k of ['enabled', 'pulse', 'story', 'bell', 'counterEnabled'] as const) if (typeof b[k] === 'boolean') s[k] = b[k];
    if ('channelId' in b) {
      const id = snowflake(b.channelId);
      s.channelId = id && guild.channels.cache.has(id) ? id : null;
      s.lastError = null;
    }
    if (typeof b.ping === 'string' && ['none', 'here', 'everyone', 'role'].includes(b.ping)) s.ping = b.ping;
    if ('pingRoleId' in b) s.pingRoleId = snowflake(b.pingRoleId);
    if ('template' in b) s.template = text(b.template, 1500);
    if (b.look === 'card' || b.look === 'text') s.look = b.look;
    if ('counterFormat' in b) s.counterFormat = text(b.counterFormat, 80);
    if (s.counterFormat && !s.counterFormat.includes('{count}'))
      throw new BadRequestException('The counter name needs {count}, the bot puts the number there.');
    if (s.counterEnabled && !(s.counterChannelId && guild.channels.cache.has(s.counterChannelId))) s.counterChannelId = await this.createCounter(guild, s);
    if (!s.counterEnabled && was.counterEnabled && s.counterChannelId) {
      await guild.channels.cache
        .get(s.counterChannelId)
        ?.delete('Kick counter switched off')
        .catch(() => null);
      s.counterChannelId = null;
    }
    const saved = await this.settingsRepo.save(s);
    // Switched back on: a stream that is already running is not news.
    if (saved.enabled && !was.enabled) await this.links.update({ guildId: guild.id }, { since: new Date() });
    return saved;
  }

  private async counterName(guildId: string, s: KickSettings): Promise<string | null> {
    const [link] = await this.guildLinks(guildId);
    const ch = link ? await this.channels.findOne({ where: { userId: link.userId } }) : null;
    return ch && ch.subscribers !== null ? (s.counterFormat ?? DEFAULT_KICK_COUNTER).replace(/\{count\}/g, compact(ch.subscribers)).slice(0, 100) : null;
  }
  private async createCounter(guild: Guild, s: KickSettings): Promise<string> {
    const name = await this.counterName(guild.id, s);
    if (!name) throw new BadRequestException('Add a Kick streamer first.');
    try {
      const ch = await guild.channels.create({
        name,
        type: ChannelType.GuildVoice,
        permissionOverwrites: [{ id: guild.roles.everyone.id, deny: [PermissionFlagsBits.Connect] }],
        reason: 'Kick subscriber counter',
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
    if (name && ch.name !== name) await ch.setName(name).catch((e: Error) => this.logger.warn(`Kick counter ${guild.id}: ${e.message}`));
  }

  // ── Messages ────────────────────────────────────────────

  async style(guildId: string): Promise<RankCardStyle> {
    const s = await this.leveling.peekSettings(guildId).catch(() => null);
    return (s ?? DEFAULT_CARD_STYLE) as RankCardStyle;
  }
  private card(ch: Face, v: KickStream, style: RankCardStyle): Promise<Buffer> {
    const base = {
      creator: ch.name || ch.slug,
      slug: ch.slug,
      avatarUrl: ch.avatarUrl,
      title: v.title,
      category: v.category,
      thumbUrl: v.thumbUrl,
      viewers: v.viewers,
      startedAt: v.startedAt,
    };
    return v.endedAt
      ? renderKickStory({ ...base, endedAt: v.endedAt, peak: v.peak, games: gameSpans(v.games, v.startedAt, v.endedAt) }, style)
      : renderKickLive(base, style);
  }

  /** Text, card and buttons for the stream's current state. */
  async message(guildId: string, s: KickSettings, ch: Face, v: KickStream, ping = true, buttons = true): Promise<MessageCreateOptions> {
    const url = `https://kick.com/${ch.slug}`;
    const card = s.look !== 'text';
    const vars = {
      ping: ping ? pingText(s.ping, s.pingRoleId) : '',
      creator: defuse(ch.name || ch.slug),
      title: defuse(v.title),
      game: defuse(v.category),
      link: card ? `<${url}>` : url,
    };
    let content: string;
    if (v.endedAt) {
      content = fillTemplate(`⚫ **{creator}** was live on Kick for ${spanText(v.endedAt.getTime() - v.startedAt.getTime())}.`, vars);
      if (!card) {
        const spans = gameSpans(v.games, v.startedAt, v.endedAt).slice(0, 8);
        if (spans.length) content += `\n${spans.map((g) => `${defuse(g.name)} · ${spanText(g.ms)}`).join('\n')}`;
        if (v.peak) content += `\nMost viewers: ${compact(v.peak)}`;
      }
    } else {
      const tpl = s.template ?? DEFAULT_KICK_TEMPLATE;
      content = fillTemplate(tpl, vars) || '\u200b';
      if (!card && !tpl.includes('{link}')) content += `\n${url}`;
    }
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setStyle(ButtonStyle.Link)
        .setURL(v.endedAt ? `${url}/videos` : url)
        .setLabel(v.endedAt ? 'Past streams' : 'Watch on Kick'),
    );
    if (s.bell && buttons) row.addComponents(this.bellButton(ch.userId, await this.bells.count({ where: { guildId, userId: ch.userId } })));
    const files = card ? [new AttachmentBuilder(await this.card(ch, v, await this.style(guildId)), { name: 'kick.png' })] : [];
    return { content: content.slice(0, 2000), files, components: [row as never] };
  }
  bellButton(userId: string, n: number): ButtonBuilder {
    return new ButtonBuilder()
      .setCustomId(`${KICK_BELL}/${userId}`)
      .setStyle(ButtonStyle.Secondary)
      .setLabel(n ? `🔔 Ping me next time · ${n}` : '🔔 Ping me next time');
  }
  /** What the live message shows; an edit happens only when this changes. */
  drawnKey(ch: Face, v: KickStream): string {
    return `${ch.name}|${v.title}|${v.category}|${compact(v.viewers)}`.slice(0, 400);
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

  // ── Bell ────────────────────────────────────────────────

  async toggleBell(guildId: string, userId: string, memberId: string): Promise<{ on: boolean; count: number; name: string; slug: string } | null> {
    const ch = (await this.links.findOne({ where: { guildId, userId } })) ? await this.channels.findOne({ where: { userId } }) : null;
    if (!ch) return null;
    const r = await this.bells.delete({ guildId, userId, memberId });
    if (!r.affected) await this.bells.upsert({ guildId, userId, memberId }, ['guildId', 'userId', 'memberId']);
    return { on: !r.affected, count: await this.bells.count({ where: { guildId, userId } }), name: ch.name || ch.slug, slug: ch.slug };
  }

  // ── Dashboard helpers ───────────────────────────────────

  private sample(kind: KickPreview): KickStream {
    const now = Date.now();
    const at = (min: number): Date => new Date(now - min * 60_000);
    const base = {
      userId: '',
      title: 'Your stream title shows up here',
      category: 'Minecraft',
      thumbUrl: null,
      viewers: 1204,
      peak: 1850,
      awaySince: null,
      endedAt: null,
      startedAt: at(50),
      games: [],
    } as unknown as KickStream;
    if (kind === 'live') return base;
    return {
      ...base,
      startedAt: at(240),
      endedAt: at(10),
      games: [
        { name: 'Just Chatting', from: at(240).toISOString() },
        { name: 'Minecraft', from: at(205).toISOString() },
        { name: 'Fall Guys', from: at(70).toISOString() },
      ],
    };
  }

  /** PNG for the dashboard: the first streamer with their current or last stream, a sample otherwise. */
  async preview(guildId: string, kind: KickPreview): Promise<{ png: Buffer; sample: boolean }> {
    const [link] = await this.guildLinks(guildId);
    const found = link ? await this.channels.findOne({ where: { userId: link.userId } }) : null;
    const last = found ? await this.streams.find({ where: { userId: found.userId }, order: { startedAt: 'DESC' }, take: 5 }) : [];
    const real = last.find((x) => Boolean(x.endedAt) === (kind === 'ended'));
    const ch = found ?? ({ userId: '', slug: 'yourname', name: 'Your channel', avatarUrl: null } as KickChannel);
    return { png: await this.card(ch, real ?? this.sample(kind), await this.style(guildId)), sample: !real };
  }

  /** Sends the current stream (or a sample) to the chosen channel, without mentioning anyone. */
  async test(guild: Guild): Promise<void> {
    const s = await this.settings(guild.id);
    if (!s.channelId) throw new BadRequestException('Pick a channel and save first.');
    const [link] = await this.guildLinks(guild.id);
    const ch = link ? await this.channels.findOne({ where: { userId: link.userId } }) : null;
    if (!ch) throw new BadRequestException('Add a Kick streamer first.');
    const live = (await this.streams.find({ where: { userId: ch.userId }, order: { startedAt: 'DESC' }, take: 1 })).find((x) => !x.endedAt);
    try {
      const m = await this.message(guild.id, s, ch, live ?? this.sample('live'), false);
      await this.send(guild, s.channelId, { ...m, content: `🧪 Test\n${m.content}`.slice(0, 2000) });
    } catch (e) {
      throw new BadRequestException(`Discord refused the message: ${(e as Error).message}`);
    }
  }
}
