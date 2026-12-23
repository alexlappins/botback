import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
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
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { In, IsNull, MoreThan, Repository } from 'typeorm';

import { DEFAULT_CARD_STYLE } from '../cards/card-style';
import { LevelingService } from '../leveling/leveling.service';
import type { RankCardStyle } from '../leveling/rank-card-renderer.service';
import { BotPersonalizationService } from '../personalization/bot-personalization.service';
import { PREMIUM_LIMITS, limitsFor, premiumRequired } from '../premium/plan-limits';
import { PremiumService } from '../premium/premium.service';
import { renderLiveCard } from '../twitch/live-card-renderer';
import { decryptToken, encryptToken } from '../twitch/token-crypto';
import { TikTokAccount, TikTokDay, TikTokInvite, TikTokLink, TikTokLive, TikTokPost, TikTokSettings } from './entities/tiktok.entities';
import { TikTokApiError, TikTokApiService, type TikTokTokens, type TikTokVideo } from './tiktok-api.service';
import { type RecapCardData, type VideoCardData, renderMilestoneCard, renderRecapCard, renderVideoCard } from './tiktok-cards';
import { FOLLOWER_MILESTONES, compact, defuse, fillTemplate, parseUsername, pingText, reachedMilestone, spanText } from './tiktok.util';

export const DEFAULT_TEMPLATE = '{ping} 🎵 New TikTok from **{creator}**!';
export const DEFAULT_LIVE_TEMPLATE = '{ping} 🔴 **{creator}** is live on TikTok!';
export const DEFAULT_COUNTER = '🎵 TikTok: {count}';
const INVITE_DAYS = 7;
const STATE_MIN = 15;

const snowflake = (v: unknown): string | null => (typeof v === 'string' && /^\d{5,32}$/.test(v) ? v : null);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export interface OAuthState {
  g: string;
  /** Discord user who started it (dashboard) */
  u?: string;
  /** invite token (teammate) */
  t?: string;
  n: string;
  exp: number;
}
export type PreviewKind = 'video' | 'views' | 'followers' | 'recap' | 'live';

/** Accounts, settings, rendering and sending. The watcher decides when; this class knows how. */
@Injectable()
export class TikTokService {
  private readonly logger = new Logger(TikTokService.name);
  private readonly refreshing = new Map<string, Promise<string | null>>();
  /** Newest videos per account from the last check: previews and tests use real data without extra calls. */
  readonly recent = new Map<string, TikTokVideo[]>();

  constructor(
    @InjectRepository(TikTokAccount) readonly accounts: Repository<TikTokAccount>,
    @InjectRepository(TikTokLink) readonly links: Repository<TikTokLink>,
    @InjectRepository(TikTokSettings) readonly settingsRepo: Repository<TikTokSettings>,
    @InjectRepository(TikTokPost) readonly posts: Repository<TikTokPost>,
    @InjectRepository(TikTokDay) readonly days: Repository<TikTokDay>,
    @InjectRepository(TikTokLive) readonly lives: Repository<TikTokLive>,
    @InjectRepository(TikTokInvite) readonly invites: Repository<TikTokInvite>,
    @Inject(Client) readonly client: Client,
    readonly api: TikTokApiService,
    readonly premium: PremiumService,
    private readonly leveling: LevelingService,
    private readonly personalization: BotPersonalizationService,
    private readonly config: ConfigService,
  ) {}

  // ── OAuth state ─────────────────────────────────────────

  private sign(payload: string): string {
    return createHmac('sha256', `tiktok-state:${this.api.stateKey}`).update(payload).digest('base64url');
  }
  makeState(s: Omit<OAuthState, 'n' | 'exp'>): { state: string; nonce: string } {
    const nonce = randomBytes(16).toString('base64url');
    const body = Buffer.from(JSON.stringify({ ...s, n: nonce, exp: Date.now() + STATE_MIN * 60_000 })).toString('base64url');
    return { state: `${body}.${this.sign(body)}`, nonce };
  }
  /** Valid only if we signed it, it is fresh and it comes back to the browser that started it. */
  readState(state: unknown, nonce: string | null): OAuthState | null {
    if (typeof state !== 'string' || !nonce || !this.api.configured()) return null;
    const [body, sig] = state.split('.');
    if (!body || !sig) return null;
    const a = Buffer.from(sig);
    const b = Buffer.from(this.sign(body));
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    try {
      const s = JSON.parse(Buffer.from(body, 'base64url').toString()) as OAuthState;
      return s.exp > Date.now() && s.n === nonce ? s : null;
    } catch {
      return null;
    }
  }

  // ── Accounts ────────────────────────────────────────────

  guildLinks(guildId: string): Promise<TikTokLink[]> {
    return this.links.find({ where: { guildId }, order: { createdAt: 'ASC' } });
  }

  /** Links that work right now: the oldest ones within the plan. Extra ones stay stored and resume with Premium. */
  async runningLinks(guildId: string, premium: boolean): Promise<TikTokLink[]> {
    return (await this.guildLinks(guildId)).slice(0, limitsFor(premium).tiktokAccounts);
  }

  private applyTokens(row: TikTokAccount, t: TikTokTokens): void {
    row.accessTokenEnc = encryptToken(t.accessToken);
    row.refreshTokenEnc = encryptToken(t.refreshToken);
    row.accessExpiresAt = new Date(Date.now() + t.expiresIn * 1000);
    if (t.scopes.length) row.scopes = t.scopes;
    row.status = 'active';
  }

  async connect(guildId: string, code: string, byInvite: boolean): Promise<TikTokAccount> {
    const tokens = await this.api.exchange(code);
    if (!tokens.scopes.includes('video.list')) {
      if (!(await this.accounts.findOne({ where: { openId: tokens.openId } }))) await this.api.revoke(tokens.accessToken).catch(() => null);
      throw new BadRequestException('scopes');
    }
    const user = await this.api.user(tokens.accessToken);
    const existing = await this.links.findOne({ where: { guildId, openId: tokens.openId } });
    if (!existing) {
      const max = limitsFor(await this.premium.isPremium(guildId)).tiktokAccounts;
      if ((await this.links.count({ where: { guildId } })) >= max) {
        // Do not keep (or revoke) anything: the same account may be working on another server.
        if (!(await this.accounts.findOne({ where: { openId: tokens.openId } }))) await this.api.revoke(tokens.accessToken).catch(() => null);
        throw new BadRequestException('limit');
      }
    }
    const row = (await this.accounts.findOne({ where: { openId: tokens.openId } })) ?? this.accounts.create({ openId: tokens.openId });
    this.applyTokens(row, tokens);
    Object.assign(row, {
      username: user.username.toLowerCase(),
      displayName: user.displayName || user.username,
      avatarUrl: user.avatarUrl,
      followers: user.followers,
      likes: String(user.likes),
      videoCount: user.videoCount,
      checkedAt: new Date(),
    });
    await this.accounts.save(row);
    // Reconnected after a break: nothing published in between is posted afterwards.
    const milestone = reachedMilestone(user.followers, FOLLOWER_MILESTONES);
    if (existing) await this.links.update({ id: existing.id }, { since: new Date(), followerMilestone: Math.max(existing.followerMilestone, milestone) });
    else await this.links.save(this.links.create({ guildId, openId: row.openId, since: new Date(), byInvite, followerMilestone: milestone }));
    void this.latest(row).catch(() => null);
    return row;
  }

  /** Removes the account from this server; when no server uses it any more, revokes access and deletes its data. */
  async disconnect(guildId: string, linkId: string): Promise<void> {
    const link = await this.links.findOne({ where: { id: linkId, guildId } });
    if (!link) return;
    await this.links.delete({ id: link.id });
    await this.posts.delete({ guildId, openId: link.openId });
    const guild = this.client.guilds.cache.get(guildId);
    if (guild && !(await this.links.count({ where: { guildId } }))) {
      // No account left: a counter with a frozen number would lie.
      const s = await this.settings(guildId);
      if (s.counterEnabled) await this.save(guild, { counterEnabled: false }).catch((e: Error) => this.logger.warn(`TikTok counter ${guildId}: ${e.message}`));
    }
    if ((await this.links.count({ where: { openId: link.openId } })) > 0) return;
    const acc = await this.accounts.findOne({ where: { openId: link.openId } });
    if (acc) {
      const token = await this.accessToken(acc).catch(() => null);
      if (token) await this.api.revoke(token).catch((e: Error) => this.logger.warn(`TikTok revoke: ${e.message}`));
      await this.accounts.delete({ openId: acc.openId });
    }
    await this.days.delete({ openId: link.openId });
    this.recent.delete(link.openId);
  }

  /** Working access token, refreshed when it is about to expire (one refresh at a time per account). */
  async accessToken(acc: TikTokAccount, force = false): Promise<string | null> {
    if (acc.status !== 'active') return null;
    if (!force && acc.accessExpiresAt.getTime() - Date.now() > 10 * 60_000) return decryptToken(acc.accessTokenEnc);
    const running = this.refreshing.get(acc.openId);
    if (running) return running;
    const job = this.refreshNow(acc).finally(() => this.refreshing.delete(acc.openId));
    this.refreshing.set(acc.openId, job);
    return job;
  }

  private async refreshNow(acc: TikTokAccount): Promise<string | null> {
    try {
      const t = await this.api.refresh(decryptToken(acc.refreshTokenEnc));
      this.applyTokens(acc, t);
      await this.accounts.update(
        { openId: acc.openId },
        {
          accessTokenEnc: acc.accessTokenEnc,
          refreshTokenEnc: acc.refreshTokenEnc,
          accessExpiresAt: acc.accessExpiresAt,
          scopes: acc.scopes,
          status: 'active',
        },
      );
      return t.accessToken;
    } catch (e) {
      if (!(e instanceof TikTokApiError) || !e.auth) throw e; // a network hiccup must not disconnect anyone
      this.logger.warn(`TikTok @${acc.username}: access revoked`);
      acc.status = 'revoked';
      await this.accounts.update({ openId: acc.openId }, { status: 'revoked', accessTokenEnc: '', refreshTokenEnc: '' });
      return null;
    }
  }

  /** One check of an account: newest videos + profile numbers. null = access is gone. */
  async fetchAccount(acc: TikTokAccount): Promise<TikTokVideo[] | null> {
    let token = await this.accessToken(acc);
    if (!token) return null;
    const run = async (t: string) => Promise.all([this.api.videos(t), this.api.user(t)]);
    let res: Awaited<ReturnType<typeof run>>;
    try {
      res = await run(token);
    } catch (e) {
      if (!(e instanceof TikTokApiError) || !e.auth) throw e;
      token = await this.accessToken(acc, true);
      if (!token) return null;
      res = await run(token);
    }
    const [videos, user] = res;
    const patch = {
      username: user.username.toLowerCase() || acc.username,
      displayName: user.displayName || acc.displayName,
      avatarUrl: user.avatarUrl ?? acc.avatarUrl,
      followers: user.followers,
      likes: String(user.likes),
      videoCount: user.videoCount,
      checkedAt: new Date(),
    };
    Object.assign(acc, patch);
    await this.accounts.update({ openId: acc.openId }, patch);
    await this.days.upsert({ openId: acc.openId, day: new Date().toISOString().slice(0, 10), followers: user.followers }, ['openId', 'day']);
    this.recent.set(acc.openId, videos);
    return videos;
  }

  async latest(acc: TikTokAccount): Promise<TikTokVideo[]> {
    return this.recent.get(acc.openId) ?? (await this.fetchAccount(acc)) ?? [];
  }

  // ── Invites for teammates ───────────────────────────────

  async createInvite(guildId: string, userId: string): Promise<{ url: string; expiresAt: Date }> {
    const max = limitsFor(await this.premium.isPremium(guildId)).tiktokAccounts;
    if ((await this.links.count({ where: { guildId } })) >= max) {
      throw new BadRequestException(
        max >= PREMIUM_LIMITS.tiktokAccounts
          ? `Up to ${max} TikTok accounts per server.`
          : premiumRequired(`The free plan connects ${max} TikTok accounts. Premium allows up to ${PREMIUM_LIMITS.tiktokAccounts}.`, { limit: max }),
      );
    }
    const token = randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + INVITE_DAYS * 86_400_000);
    await this.invites.save(this.invites.create({ token, guildId, createdBy: userId, expiresAt, usedAt: null }));
    return { url: `${this.frontend()}/connect/tiktok/${token}`, expiresAt };
  }
  validInvite(token: string): Promise<TikTokInvite | null> {
    return this.invites.findOne({ where: { token, usedAt: IsNull(), expiresAt: MoreThan(new Date()) } });
  }
  async claimInvite(token: string): Promise<boolean> {
    const r = await this.invites.update({ token, usedAt: IsNull(), expiresAt: MoreThan(new Date()) }, { usedAt: new Date() });
    return Boolean(r.affected);
  }
  async releaseInvite(token: string): Promise<void> {
    await this.invites.update({ token }, { usedAt: null });
  }
  frontend(): string {
    return this.config.get<string>('FRONTEND_URL', 'http://localhost:5173').replace(/\/$/, '');
  }

  // ── Settings ────────────────────────────────────────────

  async settings(guildId: string): Promise<TikTokSettings> {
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
        milestones: true,
        recap: false,
        counterEnabled: false,
        counterChannelId: null,
        counterFormat: null,
        liveUsername: null,
        liveChannelId: null,
        liveTemplate: null,
        liveHours: 4,
        lastError: null,
      })
    );
  }

  async save(guild: Guild, b: Record<string, unknown>): Promise<TikTokSettings> {
    const s = await this.settings(guild.id);
    const was = { enabled: s.enabled, counter: s.counterEnabled };
    const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
    const channel = (v: unknown): string | null => {
      const id = snowflake(v);
      return id && guild.channels.cache.has(id) ? id : null;
    };
    if (typeof b.enabled === 'boolean') s.enabled = b.enabled;
    if ('channelId' in b) {
      s.channelId = channel(b.channelId);
      s.lastError = null;
    }
    if (typeof b.ping === 'string' && ['none', 'here', 'everyone', 'role'].includes(b.ping)) s.ping = b.ping;
    if ('pingRoleId' in b) s.pingRoleId = snowflake(b.pingRoleId);
    if ('template' in b) s.template = text(b.template, 1500);
    if (b.look === 'card' || b.look === 'text') s.look = b.look;
    if (typeof b.pulse === 'boolean') s.pulse = b.pulse;
    if (typeof b.milestones === 'boolean') s.milestones = b.milestones;
    if (typeof b.recap === 'boolean') s.recap = b.recap;
    if ('counterFormat' in b) s.counterFormat = text(b.counterFormat, 80);
    if (typeof b.counterEnabled === 'boolean') s.counterEnabled = b.counterEnabled;
    if ('liveUsername' in b) {
      const raw = text(b.liveUsername, 120);
      s.liveUsername = raw ? parseUsername(raw) : null;
      if (raw && !s.liveUsername) throw new BadRequestException('This does not look like a TikTok username.');
    }
    if ('liveChannelId' in b) s.liveChannelId = channel(b.liveChannelId);
    if ('liveTemplate' in b) s.liveTemplate = text(b.liveTemplate, 1500);
    if (Number.isFinite(Number(b.liveHours)) && b.liveHours !== undefined) s.liveHours = Math.min(12, Math.max(1, Math.floor(Number(b.liveHours))));
    if (s.counterFormat && !s.counterFormat.includes('{count}'))
      throw new BadRequestException('The counter name needs {count}, the bot puts the number there.');

    if (s.counterEnabled && !(s.counterChannelId && guild.channels.cache.has(s.counterChannelId))) s.counterChannelId = await this.createCounter(guild, s);
    if (!s.counterEnabled && was.counter && s.counterChannelId) {
      await guild.channels.cache
        .get(s.counterChannelId)
        ?.delete('TikTok counter switched off')
        .catch(() => null);
      s.counterChannelId = null;
    }
    const saved = await this.settingsRepo.save(s);
    // Switched back on: start from now instead of posting everything missed.
    if (saved.enabled && !was.enabled) await this.links.update({ guildId: guild.id }, { since: new Date() });
    return saved;
  }

  private async counterName(guildId: string, s: TikTokSettings): Promise<string | null> {
    const [link] = await this.guildLinks(guildId);
    const acc = link ? await this.accounts.findOne({ where: { openId: link.openId } }) : null;
    return acc ? (s.counterFormat ?? DEFAULT_COUNTER).replace(/\{count\}/g, compact(acc.followers)).slice(0, 100) : null;
  }

  private async createCounter(guild: Guild, s: TikTokSettings): Promise<string> {
    const name = await this.counterName(guild.id, s);
    if (!name) throw new BadRequestException('Connect a TikTok account first: the counter shows its followers.');
    try {
      const ch = await guild.channels.create({
        name,
        type: ChannelType.GuildVoice,
        permissionOverwrites: [{ id: guild.roles.everyone.id, deny: [PermissionFlagsBits.Connect] }],
        reason: 'TikTok follower counter',
      });
      return ch.id;
    } catch (e) {
      throw new BadRequestException(`Could not create the counter channel: ${(e as Error).message}. The bot needs "Manage Channels".`);
    }
  }

  /** Discord allows 2 renames per 10 minutes, so this runs once per check and only when the text changed. */
  async updateCounter(guild: Guild): Promise<void> {
    const s = await this.settings(guild.id);
    if (!s.enabled || !s.counterEnabled || !s.counterChannelId) return;
    const ch = guild.channels.cache.get(s.counterChannelId);
    if (!ch) {
      // Deleted by hand in Discord = switched off.
      await this.settingsRepo.update({ guildId: guild.id }, { counterEnabled: false, counterChannelId: null });
      return;
    }
    const name = await this.counterName(guild.id, s);
    if (name && ch.name !== name) await ch.setName(name).catch((e: Error) => this.logger.warn(`TikTok counter ${guild.id}: ${e.message}`));
  }

  // ── Rendering ───────────────────────────────────────────

  async style(guildId: string): Promise<RankCardStyle> {
    const s = await this.leveling.peekSettings(guildId).catch(() => null);
    return (s ?? DEFAULT_CARD_STYLE) as RankCardStyle;
  }

  videoCard(acc: Pick<TikTokAccount, 'displayName' | 'username' | 'avatarUrl'>, v: TikTokVideo, history: [number, number][], growing: boolean): VideoCardData {
    const age = Date.now() - v.createTime * 1000;
    return {
      creator: acc.displayName,
      username: acc.username,
      avatarUrl: acc.avatarUrl,
      title: v.title,
      coverUrl: v.coverUrl,
      duration: v.duration,
      views: v.views,
      likes: v.likes,
      comments: v.comments,
      shares: v.shares,
      history,
      ageText: age < 5 * 60_000 ? 'just now' : `after ${spanText(age)}`,
      growing,
    };
  }

  watchUrl(acc: Pick<TikTokAccount, 'username'>, v: Pick<TikTokVideo, 'id' | 'shareUrl'>): string {
    try {
      const u = new URL(v.shareUrl);
      if (u.protocol === 'https:' && /(^|\.)tiktok\.com$/.test(u.hostname)) return `${u.origin}${u.pathname}`;
    } catch {
      /* fall through to the canonical address */
    }
    return `https://www.tiktok.com/@${acc.username || '_'}/video/${v.id}`;
  }

  linkRow(url: string, label: string): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(url).setLabel(label));
  }

  /** Message for a new video. `ping: false` for tests. */
  async videoMessage(guildId: string, s: TikTokSettings, acc: TikTokAccount, v: TikTokVideo, growing: boolean, ping = true): Promise<MessageCreateOptions> {
    const url = this.watchUrl(acc, v);
    const card = s.look !== 'text';
    const tpl = s.template ?? DEFAULT_TEMPLATE;
    let content = fillTemplate(tpl, {
      ping: ping ? pingText(s.ping, s.pingRoleId) : '',
      creator: defuse(acc.displayName),
      title: defuse(v.title).slice(0, 200),
      link: card ? `<${url}>` : url,
    });
    if (!card) return { content: tpl.includes('{link}') ? content : `${content}\n${url}` };
    if (!content) content = '\u200b';
    const png = await renderVideoCard(this.videoCard(acc, v, [], growing), await this.style(guildId));
    return { content, files: [new AttachmentBuilder(png, { name: 'tiktok.png' })], components: [this.linkRow(url, 'Watch on TikTok') as never] };
  }

  async recapData(acc: TikTokAccount): Promise<RecapCardData> {
    const videos = await this.latest(acc);
    const now = Date.now();
    const week = videos.filter((v) => v.createTime * 1000 > now - 7 * 86_400_000);
    const from = new Date(now - 7 * 86_400_000);
    const rows = await this.days.find({
      where: { openId: acc.openId, day: MoreThan(new Date(now - 9 * 86_400_000).toISOString().slice(0, 10)) },
      order: { day: 'ASC' },
    });
    // Only a snapshot that is really about a week old gives an honest number.
    const old = rows.find((r) => Date.parse(r.day) <= now - 5 * 86_400_000);
    const best = [...week].sort((a, b) => b.views - a.views)[0];
    const d = (x: Date): string => `${x.getUTCDate()} ${MONTHS[x.getUTCMonth()]}`;
    return {
      creator: acc.displayName,
      username: acc.username,
      avatarUrl: acc.avatarUrl,
      rangeText: `${d(from)} – ${d(new Date(now))}`,
      videos: week.length >= 20 ? '20+' : String(week.length),
      views: week.reduce((a, v) => a + v.views, 0),
      likes: week.reduce((a, v) => a + v.likes, 0),
      followers: acc.followers,
      followersGained: old ? acc.followers - old.followers : null,
      best: best ? { title: best.title, coverUrl: best.coverUrl, views: best.views } : null,
    };
  }

  /** PNG for the dashboard: real account and newest video when there is one, a marked sample otherwise. */
  async preview(guildId: string, kind: PreviewKind): Promise<{ png: Buffer; sample: boolean }> {
    const style = await this.style(guildId);
    const [link] = await this.guildLinks(guildId);
    const acc = link ? await this.accounts.findOne({ where: { openId: link.openId } }) : null;
    const s = await this.settings(guildId);
    const who = acc ?? { displayName: s.liveUsername ?? 'Your TikTok', username: s.liveUsername ?? 'yourname', avatarUrl: null };
    if (kind === 'live') {
      return { png: await renderLiveCard(this.liveData(who, ''), style), sample: !acc };
    }
    const list = acc ? await this.latest(acc).catch(() => [] as TikTokVideo[]) : [];
    if (kind === 'recap' && acc && list.length) return { png: await renderRecapCard(await this.recapData(acc), style), sample: false };
    const real = list[0];
    const v: TikTokVideo = real ?? {
      id: '0',
      createTime: Math.floor(Date.now() / 1000) - 7 * 3600,
      title: 'Your video caption shows up here #yourhashtags',
      coverUrl: null,
      shareUrl: '',
      duration: 34,
      views: 12_840,
      likes: 2_310,
      comments: 148,
      shares: 96,
    };
    if (kind === 'recap') {
      return {
        png: await renderRecapCard(
          {
            creator: who.displayName,
            username: who.username,
            avatarUrl: who.avatarUrl,
            rangeText: 'last 7 days',
            videos: '5',
            views: 184_200,
            likes: 21_400,
            followers: 12_840,
            followersGained: 612,
            best: { title: v.title, coverUrl: null, views: 112_000 },
          },
          style,
        ),
        sample: true,
      };
    }
    if (kind === 'views') {
      return {
        png: await renderMilestoneCard(
          {
            kind: 'views',
            value: 100_000,
            creator: who.displayName,
            username: who.username,
            avatarUrl: who.avatarUrl,
            coverUrl: v.coverUrl,
            title: v.title,
            note: 'in 3 days',
          },
          style,
        ),
        sample: true,
      };
    }
    if (kind === 'followers') {
      const next = FOLLOWER_MILESTONES.find((m) => m > (acc?.followers ?? 9_999)) ?? 10_000;
      const after = FOLLOWER_MILESTONES.find((m) => m > next);
      return {
        png: await renderMilestoneCard(
          {
            kind: 'followers',
            value: next,
            creator: who.displayName,
            username: who.username,
            avatarUrl: who.avatarUrl,
            coverUrl: null,
            title: '',
            note: after ? `next stop: ${compact(after)}` : 'what a ride',
          },
          style,
        ),
        sample: true,
      };
    }
    const growing = s.pulse;
    if (real) {
      const post = await this.posts.findOne({ where: { guildId, videoId: real.id } });
      return { png: await renderVideoCard(this.videoCard(who, real, post?.history ?? [], growing), style), sample: false };
    }
    const curve: [number, number][] = [
      [600, 40],
      [2400, 520],
      [7200, 1900],
      [10800, 3300],
      [14400, 5200],
      [18000, 6900],
      [21600, 9100],
      [25200, 12840],
    ];
    return { png: await renderVideoCard(this.videoCard(who, v, growing ? curve : [], growing), style), sample: true };
  }

  // ── Sending ─────────────────────────────────────────────

  channel(guild: Guild, id: string | null): TextChannel | null {
    const ch = id ? guild.channels.cache.get(id) : null;
    return ch?.isTextBased() ? (ch as TextChannel) : null;
  }

  async send(guild: Guild, channelId: string | null, msg: MessageCreateOptions): Promise<string | null> {
    const ch = this.channel(guild, channelId);
    if (!ch) throw new Error('the channel no longer exists');
    const r = await this.personalization.sendBotMessage(guild, ch, msg);
    return r.messageId ?? null;
  }
  async edit(
    guild: Guild,
    channelId: string,
    messageId: string,
    msg: Parameters<BotPersonalizationService['editBotMessage']>[3],
  ): Promise<'ok' | 'gone' | 'failed'> {
    const ch = this.channel(guild, channelId);
    return ch ? this.personalization.editBotMessage(guild, ch, messageId, msg) : 'gone';
  }

  /** "Send a test": the newest real video, without pinging anyone. */
  async test(guild: Guild): Promise<void> {
    const s = await this.settings(guild.id);
    if (!s.channelId) throw new BadRequestException('Pick a channel and save first.');
    const [link] = await this.guildLinks(guild.id);
    const acc = link ? await this.accounts.findOne({ where: { openId: link.openId } }) : null;
    if (!acc) throw new BadRequestException('Connect a TikTok account first.');
    const [v] = await this.latest(acc).catch(() => [] as TikTokVideo[]);
    if (!v) throw new BadRequestException('This TikTok account has no public videos yet.');
    try {
      await this.send(guild, s.channelId, await this.videoMessage(guild.id, s, acc, v, false, false));
    } catch (e) {
      throw new BadRequestException(`Discord refused the message: ${(e as Error).message}`);
    }
  }

  // ── LIVE ────────────────────────────────────────────────

  private liveData(who: { displayName: string; username: string; avatarUrl: string | null }, title: string) {
    return {
      streamer: who.displayName,
      login: who.username,
      avatarUrl: who.avatarUrl,
      title,
      game: 'TikTok LIVE',
      viewers: 0,
      previewUrl: null,
      platform: { name: 'TikTok', host: 'tiktok.com/@' },
    };
  }

  activeLives(guildId: string): Promise<TikTokLive[]> {
    return this.lives.find({ where: { guildId, endedAt: IsNull() }, order: { startedAt: 'DESC' } });
  }

  /**
   * TikTok gives nobody an official "went live" signal, so the creator says it with one tap;
   * the post is ours, the link is always tiktok.com/@name/live.
   */
  async startLive(guild: Guild, userId: string, opts: { username?: string | null; title?: string | null }): Promise<TikTokLive> {
    const s = await this.settings(guild.id);
    if (!s.enabled) throw new BadRequestException('The TikTok module is switched off.');
    const links = await this.guildLinks(guild.id);
    const accs = links.length ? await this.accounts.find({ where: { openId: In(links.map((l) => l.openId)) } }) : [];
    const first = accs.find((a) => a.openId === links[0]?.openId);
    const username = opts.username ? parseUsername(opts.username) : (s.liveUsername ?? (first?.username || null));
    if (!username)
      throw new BadRequestException(
        opts.username ? 'This does not look like a TikTok username.' : 'Add your TikTok username in the dashboard first (Stream → TikTok → LIVE).',
      );
    const channelId = s.liveChannelId ?? s.channelId;
    if (!channelId) throw new BadRequestException('Pick a channel in the dashboard first (Stream → TikTok).');
    if (await this.lives.findOne({ where: { guildId: guild.id, username, endedAt: IsNull() } })) {
      throw new BadRequestException(`@${username} is already announced as live. Use /tiktok end when the stream is over.`);
    }
    const acc = accs.find((a) => a.username === username);
    const who = acc ?? { displayName: username, username, avatarUrl: null };
    const now = new Date();
    const row = await this.lives.save(
      this.lives.create({
        guildId: guild.id,
        username,
        channelId,
        messageId: null,
        startedBy: userId,
        startedAt: now,
        endsAt: new Date(now.getTime() + s.liveHours * 3_600_000),
        endedAt: null,
      }),
    );
    try {
      const title = defuse(opts.title ?? '').slice(0, 150);
      const tpl = s.liveTemplate ?? DEFAULT_LIVE_TEMPLATE;
      const url = `https://www.tiktok.com/@${username}/live`;
      const png = await renderLiveCard(this.liveData(who, title), await this.style(guild.id));
      const content = fillTemplate(tpl, { ping: pingText(s.ping, s.pingRoleId), creator: defuse(who.displayName), title, link: `<${url}>` }) || '\u200b';
      row.messageId = await this.send(guild, channelId, {
        content,
        files: [new AttachmentBuilder(png, { name: 'tiktok-live.png' })],
        components: [this.linkRow(url, 'Watch LIVE') as never],
      });
      return await this.lives.save(row);
    } catch (e) {
      await this.lives.delete({ id: row.id });
      throw new BadRequestException(`Discord refused the message: ${(e as Error).message}`);
    }
  }

  async endLive(row: TikTokLive, byTimer = false): Promise<boolean> {
    const now = new Date();
    const r = await this.lives.update({ id: row.id, endedAt: IsNull() }, { endedAt: now });
    if (!r.affected) return false;
    const guild = this.client.guilds.cache.get(row.guildId);
    if (guild && row.messageId) {
      // The timer does not know when the stream really stopped, so it does not claim a length.
      const span = byTimer ? '' : ` · lasted ${spanText(now.getTime() - row.startedAt.getTime())}`;
      await this.edit(guild, row.channelId, row.messageId, {
        content: `⚫ **@${row.username}** was live on TikTok${span}. Catch the next one!`,
        attachments: [],
        files: [],
        components: [this.linkRow(`https://www.tiktok.com/@${row.username}`, 'Open the profile') as never],
      });
    }
    return true;
  }
}
