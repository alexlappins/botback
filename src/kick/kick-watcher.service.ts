import { reportDelivery } from '../common/delivery-events';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { Guild } from 'discord.js';
import { IsNull, LessThan } from 'typeorm';

import type { KickChannel, KickLink, KickPost, KickSettings, KickStream } from './entities/kick.entities';
import type { KickChannelInfo } from './kick-api.service';
import { KickService } from './kick.service';
import { GRACE_MS, KEEP_MS, gameWanted } from './kick.util';

const EDIT_MS = 5 * 60_000;
const MAX_BELLS = 400;
/** Kick allows an app 1 000 webhook subscriptions; channels beyond that live on the minute check. */
const MAX_HOOKS = 950;

export interface KickNews {
  userId: string;
  live: boolean;
  title: string;
  startedAt: Date | null;
  endedAt: Date | null;
}

/**
 * Kick tells us about a start by webhook (seconds), and every followed channel is
 * read once a minute, 50 per request. The minute check alone is enough to work:
 * webhooks only make the first message faster.
 */
@Injectable()
export class KickWatcher implements OnModuleInit {
  private readonly logger = new Logger(KickWatcher.name);
  private readonly seen = new Set<string>();
  private chain: Promise<void> = Promise.resolve();
  private busy = false;

  constructor(private readonly kick: KickService) {}

  onModuleInit(): void {
    if (!this.kick.api.configured()) this.logger.log('KICK_CLIENT_ID not set: Kick module is idle');
  }

  /** Everything that reads and writes streams and posts runs one after another. */
  private lock(fn: () => Promise<void>): Promise<void> {
    const run = this.chain.then(fn).catch((e: Error) => this.logger.warn(`Kick: ${e.message}`));
    this.chain = run;
    return run;
  }

  // ── Sources ─────────────────────────────────────────────

  @Cron('25 * * * * *', { name: 'kick.minute' })
  async minute(): Promise<void> {
    if (this.busy || !this.kick.api.configured()) return;
    this.busy = true;
    try {
      const ids = (await this.kick.channels.find({ select: { userId: true } })).map((c) => c.userId);
      if (!ids.length) return;
      const infos = await this.kick.api.channels(ids);
      await this.lock(async () => {
        for (const i of infos) await this.observe(i).catch((e: Error) => this.logger.warn(`Kick ${i.slug}: ${e.message}`));
        await this.lost();
      });
    } catch (e) {
      this.logger.warn(`Kick: ${(e as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  /** A signed "started" or "ended" from Kick. The same message can come twice. */
  news(messageId: string, n: KickNews): Promise<void> {
    if (this.seen.has(messageId) || !this.kick.api.configured()) return Promise.resolve();
    this.seen.add(messageId);
    if (this.seen.size > 2_000) for (const x of [...this.seen].slice(0, 1_000)) this.seen.delete(x);
    return this.lock(async () => {
      if (!(await this.kick.channels.findOne({ where: { userId: n.userId } }))) return;
      const [i] = await this.kick.api.channels([n.userId]);
      if (!i) return;
      const open = await this.open(n.userId);
      if (!n.live) {
        // An old "ended" that arrives late must not close the stream that is on now.
        if (open && !open.awaySince && !i.live && (n.endedAt ?? new Date()) > open.startedAt)
          await this.kick.streams.update({ id: open.id }, { awaySince: n.endedAt ?? new Date() });
        return;
      }
      // The channel endpoint can lag a little behind the webhook.
      await this.observe(i.live ? i : { ...i, live: true, title: n.title.slice(0, 200) || i.title, startedAt: n.startedAt ?? new Date(), viewers: 0 });
    });
  }

  @Cron('50 3-59/10 * * * *', { name: 'kick.counters' })
  async counters(): Promise<void> {
    if (!this.kick.api.configured()) return;
    for (const s of await this.kick.settingsRepo.find({ where: { enabled: true, counterEnabled: true } })) {
      const guild = this.kick.client.guilds.cache.get(s.guildId);
      if (guild?.available) await this.kick.updateCounter(guild).catch((e: Error) => this.logger.warn(`Kick counter ${s.guildId}: ${e.message}`));
    }
  }

  /** Names and pictures, webhook subscriptions, and the 24-hour rule. */
  @Cron('30 41 * * * *', { name: 'kick.house' })
  async house(): Promise<void> {
    if (!this.kick.api.configured()) return;
    const old = new Date(Date.now() - KEEP_MS);
    await this.lock(async () => {
      for (const v of await this.kick.streams.find({ where: { endedAt: LessThan(old) }, select: { id: true } })) {
        await this.kick.posts.delete({ streamId: v.id });
        await this.kick.streams.delete({ id: v.id });
      }
    });
    try {
      const stale = (await this.kick.channels.find({ where: { namedAt: LessThan(new Date(Date.now() - 12 * 3_600_000)) } })).map((c) => c.userId);
      for (const [userId, f] of await this.kick.api.users(stale)) {
        await this.kick.channels.update({ userId }, { ...(f.name ? { name: f.name } : {}), avatarUrl: f.avatarUrl, namedAt: new Date() });
      }
      await this.hooks();
    } catch (e) {
      this.logger.warn(`Kick: ${(e as Error).message}`);
    }
  }

  /** Kick drops subscriptions of an app whose webhook fails for a day: put back what is missing, cancel what nobody needs. */
  private async hooks(): Promise<void> {
    const real = await this.kick.api.hooks();
    const chans = await this.kick.channels.find({ order: { createdAt: 'ASC' } });
    const byUser = new Map<string, string>();
    for (const h of real) {
      if (byUser.has(h.userId) || !chans.some((c) => c.userId === h.userId)) await this.kick.api.unsubscribe(h.id).catch(() => null);
      else byUser.set(h.userId, h.id);
    }
    let room = MAX_HOOKS - byUser.size;
    for (const c of chans) {
      const id = byUser.get(c.userId) ?? null;
      if (id !== c.hookId) await this.kick.channels.update({ userId: c.userId }, { hookId: id });
      if (!id && room-- > 0) await this.kick.hook(c);
    }
  }

  // ── Stream state ────────────────────────────────────────

  private open(userId: string): Promise<KickStream | null> {
    return this.kick.streams.findOne({ where: { userId, endedAt: IsNull() }, order: { startedAt: 'DESC' } });
  }

  private async observe(i: KickChannelInfo): Promise<void> {
    const ch = await this.kick.channels.findOne({ where: { userId: i.userId } });
    if (!ch) return;
    Object.assign(ch, { slug: i.slug || ch.slug, subscribers: i.subscribers, checkedAt: new Date() });
    await this.kick.channels.update({ userId: ch.userId }, { slug: ch.slug, subscribers: ch.subscribers, checkedAt: ch.checkedAt });
    const now = new Date();
    let v = await this.open(i.userId);
    if (!i.live) {
      if (!v) return;
      if (!v.awaySince) await this.kick.streams.update({ id: v.id }, { awaySince: now });
      else if (now.getTime() - v.awaySince.getTime() >= GRACE_MS) await this.finish(ch, v);
      return;
    }
    // Back after a real break that nobody saw the end of (the bot was off): that is a new stream.
    if (v?.awaySince && now.getTime() - v.awaySince.getTime() >= GRACE_MS && i.startedAt && i.startedAt > v.awaySince) {
      await this.finish(ch, v);
      v = null;
    }
    v ??= this.kick.streams.create({
      userId: i.userId,
      startedAt: i.startedAt ?? now,
      peak: 0,
      games: [],
      awaySince: null,
      endedAt: null,
    });
    Object.assign(v, {
      title: i.title,
      category: i.category || v.category || '',
      thumbUrl: i.thumbUrl,
      viewers: i.viewers,
      peak: Math.max(v.peak, i.viewers),
      awaySince: null,
    });
    if (i.category && v.games.at(-1)?.name !== i.category && v.games.length < 60) v.games = [...v.games, { name: i.category, from: now.toISOString() }];
    v = await this.kick.streams.save(v);
    await this.spread(ch, v);
  }

  private async finish(ch: KickChannel, v: KickStream): Promise<void> {
    const end = v.awaySince && v.awaySince > v.startedAt ? v.awaySince : new Date(Math.max(Date.now(), v.startedAt.getTime() + 60_000));
    v.endedAt = end;
    await this.kick.streams.update({ id: v.id }, { endedAt: end });
    for (const p of await this.kick.posts.find({ where: { streamId: v.id, done: false } })) {
      const guild = this.kick.client.guilds.cache.get(p.guildId);
      await this.kick.posts.update({ id: p.id }, { done: true });
      if (!guild?.available || !p.messageId) continue;
      try {
        const s = await this.kick.settings(p.guildId);
        if (!s.story) await this.kick.unsend(guild, p.channelId, p.messageId);
        else await this.kick.edit(guild, p.channelId, p.messageId, await this.kick.message(guild.id, { ...s, look: p.look } as KickSettings, ch, v, false));
      } catch (e) {
        this.logger.warn(`Kick ${ch.slug} → ${p.guildId}: ${(e as Error).message}`);
      }
    }
  }

  /** Banned or deleted channels vanish from the answers: do not leave them "live" for ever. */
  private async lost(): Promise<void> {
    for (const ch of await this.kick.channels.find({ where: { checkedAt: LessThan(new Date(Date.now() - 45 * 60_000)) } })) {
      const v = await this.open(ch.userId);
      if (v) await this.finish(ch, { ...v, awaySince: v.awaySince ?? ch.checkedAt });
    }
  }

  // ── Posting ─────────────────────────────────────────────

  private async spread(ch: KickChannel, v: KickStream): Promise<void> {
    for (const link of await this.kick.links.find({ where: { userId: ch.userId } })) {
      const guild = this.kick.client.guilds.cache.get(link.guildId);
      if (!guild?.available) continue;
      try {
        const s = await this.kick.settings(guild.id);
        const post = await this.kick.posts.findOne({ where: { guildId: guild.id, streamId: v.id } });
        if (post) {
          await this.follow(guild, s, ch, v, post);
          continue;
        }
        const premium = await this.kick.premium.isPremium(guild.id);
        if (!s.enabled || v.startedAt <= link.since || !(await this.kick.runningLinks(guild.id, premium)).some((l) => l.id === link.id)) continue;
        if (premium && !gameWanted(link.games, v.category)) continue;
        await this.first(guild, s, ch, v, link);
      } catch (e) {
        this.logger.warn(`Kick ${ch.slug} → ${guild.id}: ${(e as Error).message}`);
      }
    }
  }

  private async first(guild: Guild, s: KickSettings, ch: KickChannel, v: KickStream, link: KickLink): Promise<void> {
    const channelId = link.discordChannelId ?? s.channelId;
    if (!channelId) return;
    // The row goes in first: a restart in the middle can lose a post, but can never send it twice.
    const claim = await this.kick.posts
      .createQueryBuilder()
      .insert()
      .values({
        guildId: guild.id,
        streamId: v.id,
        userId: ch.userId,
        channelId,
        messageId: null,
        done: false,
        look: s.look,
        drawn: this.kick.drawnKey(ch, v),
        editedAt: null,
      })
      .orIgnore()
      .returning('id')
      .execute();
    const id = (claim.raw as { id: string }[])[0]?.id;
    if (!id) return;
    try {
      const messageId = await this.kick.send(guild, channelId, await this.kick.message(guild.id, s, ch, v));
      await this.kick.posts.update({ id }, { messageId });
      if (s.lastError) await this.setError(guild.id, null);
    } catch (e) {
      // Tried again a minute later, for as long as the stream is on.
      reportDelivery(guild.id, 'kick', channelId, e);
      await this.kick.posts.delete({ id });
      if (s.lastError !== (e as Error).message.slice(0, 200)) await this.setError(guild.id, (e as Error).message);
      return;
    }
    if (!s.bell) return;
    const users = (await this.kick.bells.find({ where: { guildId: guild.id, userId: ch.userId }, take: MAX_BELLS })).map((b) => `<@${b.memberId}>`);
    for (let i = 0; i < users.length; i += 80) {
      await this.kick
        .send(guild, channelId, { content: `🔔 ${users.slice(i, i + 80).join(' ')}` })
        .catch((e: Error) => this.logger.warn(`Kick bells ${guild.id}: ${e.message}`));
    }
  }

  private async setError(guildId: string, text: string | null): Promise<void> {
    await this.kick.settingsRepo.update({ guildId }, { lastError: text?.slice(0, 200) ?? null });
  }

  /** Viewers every five minutes at most; a new title or game right away. */
  private async follow(guild: Guild, s: KickSettings, ch: KickChannel, v: KickStream, p: KickPost): Promise<void> {
    if (!s.pulse || !p.messageId || p.done || p.look !== 'card') return;
    const drawn = this.kick.drawnKey(ch, v);
    if (drawn === p.drawn) return;
    const text = (k: string): string => k.slice(0, k.lastIndexOf('|'));
    if (text(drawn) === text(p.drawn) && Date.now() - (p.editedAt ?? p.postedAt).getTime() < EDIT_MS) return;
    const r = await this.kick.edit(guild, p.channelId, p.messageId, await this.kick.message(guild.id, { ...s, look: p.look } as KickSettings, ch, v));
    await this.kick.posts.update({ id: p.id }, { editedAt: new Date(), ...(r === 'ok' ? { drawn } : {}), ...(r === 'gone' ? { messageId: null } : {}) });
  }
}
