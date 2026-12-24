import { reportDelivery } from '../common/delivery-events';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { AttachmentBuilder, type Guild } from 'discord.js';
import { In, IsNull, LessThan, MoreThan, Not } from 'typeorm';

import { PULSE_HOURS, compact, defuse, pulseDue, reachedMilestone } from '../tiktok/tiktok.util';
import type { YouTubeChannel, YouTubeLink, YouTubePost, YouTubeSettings, YouTubeVideo, YtKind, YtState } from './entities/youtube.entities';
import type { YtVideoInfo } from './youtube-api.service';
import { YouTubeService } from './youtube.service';
import { ANNOUNCE_AHEAD_MS, SUB_STEPS, VIEW_STEPS, upcomingDue } from './youtube.util';

const DAY = 86_400_000;
/** YouTube allows keeping public statistics for 30 days at most. */
const KEEP_DAYS = 29;
const MAX_BELLS = 400;
const LIVE_EDIT_MS = 5 * 60_000;

/**
 * Three sources feed one queue of video ids: Google's push hub (seconds after
 * publishing), the public feeds (safety net, every 15 minutes) and our own list
 * of streams that are scheduled or live. Asking about 50 videos costs one unit.
 */
@Injectable()
export class YouTubeWatcher implements OnModuleInit {
  private readonly logger = new Logger(YouTubeWatcher.name);
  private readonly queue = new Set<string>();
  /** Videos Discord refused to take: tried again with the feeds, until they are a day old. */
  private readonly retry = new Set<string>();
  private chain: Promise<void> = Promise.resolve();
  private feedsBusy = false;

  constructor(private readonly yt: YouTubeService) {}

  onModuleInit(): void {
    if (!this.yt.api.configured()) this.logger.log('YOUTUBE_API_KEY not set: YouTube module is idle');
  }

  enqueue(ids: string[]): void {
    for (const id of ids) if (this.queue.size < 5_000) this.queue.add(id);
  }

  /** Everything that reads and writes posts runs one after another. */
  private lock(fn: () => Promise<void>): Promise<void> {
    const run = this.chain.then(fn).catch((e: Error) => this.logger.warn(`YouTube: ${e.message}`));
    this.chain = run;
    return run;
  }

  // ── Timers ──────────────────────────────────────────────

  @Cron('*/20 * * * * *', { name: 'youtube.queue' })
  drain(): Promise<void> {
    if (!this.queue.size || !this.yt.api.configured()) return Promise.resolve();
    return this.lock(async () => {
      const ids = [...this.queue].slice(0, 200);
      for (const id of ids) this.queue.delete(id);
      if (ids.length) await this.refresh(ids);
    });
  }

  /** Scheduled and live streams. */
  @Cron('5 * * * * *', { name: 'youtube.streams' })
  streams(): Promise<void> {
    if (!this.yt.api.configured()) return Promise.resolve();
    return this.lock(async () => {
      const now = Date.now();
      const rows = await this.yt.videos.find({ where: { state: In(['upcoming', 'live'] as YtState[]) } });
      const due = rows.filter((v) => (v.state === 'live' ? now - v.checkedAt.getTime() >= 50_000 : upcomingDue(v.startsAt, v.checkedAt, now)));
      if (due.length) await this.refresh(due.map((v) => v.videoId));
    });
  }

  /** Numbers of published videos, milestones, channel names and counters. */
  @Cron('40 7-59/10 * * * *', { name: 'youtube.numbers' })
  numbers(): Promise<void> {
    if (!this.yt.api.configured()) return Promise.resolve();
    return this.lock(async () => {
      if (!this.yt.api.roomForExtras()) return;
      const links = await this.yt.links.find();
      const ids = [...new Set(links.map((l) => l.channelId))];
      if (!ids.length) return;
      for (const i of await this.yt.api.channels(ids)) await this.yt.saveChannel(i);
      const posts = await this.yt.posts.find({
        where: { state: 'done', postedAt: MoreThan(new Date(Date.now() - KEEP_DAYS * DAY)) },
        select: { videoId: true, postedAt: true },
      });
      // Fresh posts every time, older ones once an hour: they matter only for milestones.
      const hourly = new Date().getUTCMinutes() < 10;
      const vids = [...new Set(posts.filter((p) => hourly || Date.now() - p.postedAt.getTime() < PULSE_HOURS.premium * 3_600_000).map((p) => p.videoId))];
      if (vids.length) await this.refresh(vids);
      await this.subscribers(links);
      for (const id of new Set(links.map((l) => l.guildId))) {
        const guild = this.yt.client.guilds.cache.get(id);
        if (guild?.available) await this.yt.updateCounter(guild).catch((e: Error) => this.logger.warn(`YouTube counter ${id}: ${e.message}`));
      }
    });
  }

  /** Safety net for lost pushes. Costs no quota. */
  @Cron('15 4-59/15 * * * *', { name: 'youtube.feeds' })
  async feeds(): Promise<void> {
    if (this.feedsBusy || !this.yt.api.configured()) return;
    this.feedsBusy = true;
    this.enqueue([...this.retry]);
    this.retry.clear();
    try {
      const chans = [...new Set((await this.yt.links.find({ select: { channelId: true } })).map((l) => l.channelId))];
      for (const id of chans) {
        const ids = (await this.yt.api.feed(id).catch(() => [] as string[])).slice(0, 5);
        if (!ids.length) continue;
        const known = new Set((await this.yt.videos.find({ where: { videoId: In(ids) }, select: { videoId: true } })).map((v) => v.videoId));
        this.enqueue(ids.filter((x) => !known.has(x)));
      }
    } catch (e) {
      this.logger.warn(`YouTube feeds: ${(e as Error).message}`);
    } finally {
      this.feedsBusy = false;
    }
  }

  /** Push subscriptions live 5 days; renewed a day early. Old data is thrown away. */
  @Cron('0 23 * * * *', { name: 'youtube.house' })
  async house(): Promise<void> {
    if (!this.yt.api.configured()) return;
    const soon = new Date(Date.now() + DAY);
    const rows = await this.yt.channels.find({ where: [{ leaseUntil: IsNull() }, { leaseUntil: LessThan(soon) }] });
    for (const c of rows) await this.yt.api.hub('subscribe', c.channelId).catch((e: Error) => this.logger.warn(`YouTube ${c.title}: ${e.message}`));
    const old = new Date(Date.now() - KEEP_DAYS * DAY);
    await this.lock(async () => {
      await this.yt.videos.delete({ state: 'done' as YtState, publishedAt: LessThan(old) });
      await this.yt.videos.delete({ checkedAt: LessThan(old) });
      await this.yt.posts.delete({ state: 'done' as YtState, postedAt: LessThan(old) });
    });
  }

  // ── Reading YouTube ─────────────────────────────────────

  private stateOf(i: YtVideoInfo): YtState {
    if (i.broadcast === 'live') return 'live';
    return i.broadcast === 'upcoming' ? 'upcoming' : 'done';
  }
  private async kindOf(i: YtVideoInfo, known: YouTubeVideo | null): Promise<YtKind> {
    // A premiere has its length before it starts; a stream has none until it is over.
    if (known && (known.kind === 'stream' || known.kind === 'premiere')) return known.kind;
    if (i.scheduledAt || i.startedAt) return i.broadcast !== 'none' && i.duration > 0 ? 'premiere' : 'stream';
    if (known) return known.kind;
    return i.duration > 0 && i.duration <= 180 && (i.tagged || (await this.yt.api.isShort(i.channelId, i.id))) ? 'short' : 'video';
  }

  private async refresh(ids: string[]): Promise<void> {
    const links = await this.yt.links.find();
    const followed = new Set(links.map((l) => l.channelId));
    const infos = await this.yt.api.videos(ids);
    const answered = new Set(infos.map((i) => i.id));
    for (const i of infos) {
      if (!followed.has(i.channelId)) continue;
      const known = await this.yt.videos.findOne({ where: { videoId: i.id } });
      // Title edits of old videos also arrive as pushes: nothing to do with them.
      if (!known && i.broadcast === 'none' && Date.now() - Math.max(i.publishedAt.getTime(), i.startedAt?.getTime() ?? 0) > 2 * DAY) continue;
      const state = this.stateOf(i);
      const v = this.yt.videos.create({
        videoId: i.id,
        channelId: i.channelId,
        kind: await this.kindOf(i, known),
        state,
        title: i.title,
        thumbUrl: i.thumbUrl,
        duration: i.duration,
        publishedAt: i.publishedAt,
        startsAt: i.startedAt ?? i.scheduledAt,
        endedAt: i.endedAt,
        views: String(i.views),
        likes: i.likes === null ? null : String(i.likes),
        comments: i.comments === null ? null : String(i.comments),
        viewers: i.viewers,
        checkedAt: new Date(),
      });
      await this.yt.videos.save(v);
      const ch = await this.yt.channels.findOne({ where: { channelId: i.channelId } });
      if (ch)
        await this.spread(
          ch,
          v,
          links.filter((l) => l.channelId === i.channelId),
        );
    }
    for (const id of ids) if (!answered.has(id)) await this.vanished(id);
  }

  /** Deleted or made private. */
  private async vanished(videoId: string): Promise<void> {
    const v = await this.yt.videos.findOne({ where: { videoId } });
    for (const p of await this.yt.posts.find({ where: { videoId } })) {
      const guild = this.yt.client.guilds.cache.get(p.guildId);
      // A cancelled stream must not keep inviting people; posts about real videos stay as they are.
      if (guild?.available && p.messageId && p.state === 'upcoming') await this.yt.unsend(guild, p.channelId, p.messageId);
      if (guild?.available && p.messageId && p.state === 'live' && v) {
        const ch = await this.yt.channels.findOne({ where: { channelId: v.channelId } });
        await this.yt.edit(guild, p.channelId, p.messageId, {
          content: `⚫ **${defuse(ch?.title ?? 'The channel')}** was live on YouTube. The replay is not public.`,
          files: [],
          components: [],
        });
      }
      await this.yt.closeEvent(p, 'finish');
      await this.yt.forget(p);
    }
    await this.yt.videos.delete({ videoId });
  }

  // ── Posting ─────────────────────────────────────────────

  private async spread(ch: YouTubeChannel, v: YouTubeVideo, links: YouTubeLink[]): Promise<void> {
    for (const link of links) {
      const guild = this.yt.client.guilds.cache.get(link.guildId);
      if (!guild?.available) continue;
      try {
        const s = await this.yt.settings(guild.id);
        const premium = await this.yt.premium.isPremium(guild.id);
        if (!s.enabled || !(await this.yt.runningLinks(guild.id, premium)).some((l) => l.id === link.id)) continue;
        const post = await this.yt.posts.findOne({ where: { guildId: guild.id, videoId: v.videoId } });
        if (post) await this.follow(guild, s, ch, v, post, premium);
        else if (this.wanted(s, link, v)) await this.first(guild, s, ch, v, link, premium);
      } catch (e) {
        this.logger.warn(`YouTube ${ch.title} → ${guild.id}: ${(e as Error).message}`);
      }
    }
  }

  private wanted(s: YouTubeSettings, link: YouTubeLink, v: YouTubeVideo): boolean {
    const now = Date.now();
    if (v.kind === 'stream' ? !s.streams : v.kind === 'premiere' ? !s.premieres : v.kind === 'short' ? !s.shorts : !s.videos) return false;
    if (v.state === 'upcoming') {
      const left = (v.startsAt?.getTime() ?? 0) - now;
      return s.upcoming && left > -3_600_000 && left < ANNOUNCE_AHEAD_MS;
    }
    if (v.state === 'live') return (v.startsAt?.getTime() ?? now) > link.since.getTime();
    // A finished stream nobody was told about is old news.
    return v.kind !== 'stream' && Math.max(v.publishedAt.getTime(), v.startsAt?.getTime() ?? 0) > Math.max(link.since.getTime(), now - DAY);
  }

  private target(s: YouTubeSettings, link: YouTubeLink, v: YouTubeVideo): string | null {
    return link.discordChannelId ?? (v.kind === 'stream' || v.kind === 'premiere' ? (s.liveChannelId ?? s.channelId) : s.channelId);
  }

  private async first(guild: Guild, s: YouTubeSettings, ch: YouTubeChannel, v: YouTubeVideo, link: YouTubeLink, premium: boolean): Promise<void> {
    const channelId = this.target(s, link, v);
    if (!channelId) return;
    // The row goes in first: a restart in the middle can lose a post, but can never send it twice.
    const claim = await this.yt.posts
      .createQueryBuilder()
      .insert()
      .values({
        guildId: guild.id,
        videoId: v.videoId,
        sourceId: v.channelId,
        channelId,
        messageId: null,
        state: v.state,
        look: s.look,
        drawn: this.yt.drawnKey(ch, v),
        milestone: String(reachedMilestone(Number(v.views), VIEW_STEPS)),
        eventId: null,
        editedAt: null,
      })
      .orIgnore()
      .returning('id')
      .execute();
    const id = (claim.raw as { id: string }[])[0]?.id;
    if (!id) return;
    try {
      const messageId = await this.yt.send(guild, channelId, await this.yt.message(guild.id, s, ch, v, id));
      await this.yt.posts.update({ id }, { messageId });
      if (s.lastError) await this.setError(guild.id, s, null);
    } catch (e) {
      await this.yt.posts.delete({ id });
      this.retry.add(v.videoId);
      reportDelivery(guild.id, 'youtube', channelId, e);
      await this.setError(guild.id, s, (e as Error).message);
      return;
    }
    if (v.state === 'upcoming' && s.events && premium) await this.event(guild, ch, v, id);
  }

  private async event(guild: Guild, ch: YouTubeChannel, v: YouTubeVideo, postId: string): Promise<void> {
    const p = await this.yt.posts.findOne({ where: { id: postId } });
    if (!p) return;
    const eventId = await this.yt.openEvent(guild, ch, v, p);
    if (eventId !== p.eventId) await this.yt.posts.update({ id: p.id }, { eventId });
  }

  private async setError(guildId: string, s: YouTubeSettings, text: string | null): Promise<void> {
    s.lastError = text?.slice(0, 200) ?? null;
    await this.yt.settingsRepo.update({ guildId }, { lastError: s.lastError });
  }

  /** The video already has a message here: move it to the next state or refresh its numbers. */
  private async follow(guild: Guild, s: YouTubeSettings, ch: YouTubeChannel, v: YouTubeVideo, p: YouTubePost, premium: boolean): Promise<void> {
    if (v.state !== p.state) return this.next(guild, s, ch, v, p);
    const drawn = this.yt.drawnKey(ch, v);
    const patch: Partial<YouTubePost> = {};
    const now = Date.now();
    if (p.messageId && drawn !== p.drawn) {
      const since = now - (p.editedAt ?? p.postedAt).getTime();
      const due =
        v.state === 'upcoming'
          ? true
          : v.state === 'live'
            ? s.pulse && since >= LIVE_EDIT_MS
            : s.pulse && pulseDue(p.postedAt, p.editedAt, now, PULSE_HOURS[premium ? 'premium' : 'free']);
      if (due && (p.look === 'card' || v.state === 'upcoming')) {
        const r = await this.yt.edit(guild, p.channelId, p.messageId, await this.yt.message(guild.id, { ...s, look: p.look } as YouTubeSettings, ch, v, p.id));
        patch.editedAt = new Date();
        if (r === 'ok') patch.drawn = drawn;
        if (r === 'gone') patch.messageId = null;
        if (v.state === 'upcoming' && p.eventId) await this.event(guild, ch, v, p.id);
      }
    }
    const m = reachedMilestone(Number(v.views), VIEW_STEPS);
    const hit = v.state === 'done' && m > Number(p.milestone);
    if (hit) patch.milestone = String(m);
    if (Object.keys(patch).length) await this.yt.posts.update({ id: p.id }, patch);
    if (hit && premium && s.milestones) {
      await this.yt.send(guild, p.channelId, {
        content: `🚀 **${defuse(ch.title)}**'s video just passed **${compact(m)} views** on YouTube!\n<${this.yt.watchUrl(v)}>`,
        files: [new AttachmentBuilder(await this.yt.milestoneCard(guild.id, 'views', m, ch, v), { name: 'youtube-milestone.png' })],
      });
    }
  }

  /** scheduled → live → ended, always one message in the channel. */
  private async next(guild: Guild, s: YouTubeSettings, ch: YouTubeChannel, v: YouTubeVideo, p: YouTubePost): Promise<void> {
    const look = { ...s, look: p.look } as YouTubeSettings;
    // Claimed first, so a restart cannot announce the start twice.
    const r = await this.yt.posts.update(
      { id: p.id, state: p.state },
      {
        state: v.state,
        drawn: this.yt.drawnKey(ch, v),
        editedAt: new Date(),
        ...(v.state === 'done' ? { milestone: String(reachedMilestone(Number(v.views), VIEW_STEPS)) } : {}),
      },
    );
    if (!r.affected) return;
    if (v.state === 'live') {
      // Discord does not notify about edits: the invitation goes away and a new message with the mention comes.
      const users = (await this.yt.bells.find({ where: { postId: p.id }, take: MAX_BELLS })).map((b) => `<@${b.userId}>`);
      const msg = await this.yt.message(guild.id, look, ch, v, p.id);
      let messageId: string | null = null;
      try {
        messageId = await this.yt.send(guild, p.channelId, msg);
      } catch (e) {
        await this.yt.posts.update({ id: p.id }, { state: p.state });
        await this.setError(guild.id, s, (e as Error).message);
        return;
      }
      await this.yt.posts.update({ id: p.id }, { messageId });
      if (p.messageId) await this.yt.unsend(guild, p.channelId, p.messageId);
      for (let i = 0; i < users.length; i += 80) {
        await this.yt
          .send(guild, p.channelId, { content: `🔔 ${users.slice(i, i + 80).join(' ')}` })
          .catch((e: Error) => this.logger.warn(`YouTube bells ${guild.id}: ${e.message}`));
      }
      await this.yt.bells.delete({ postId: p.id });
      await this.yt.closeEvent(p, 'start');
      return;
    }
    if (v.state === 'done') {
      await this.yt.closeEvent(p, p.state === 'live' ? 'finish' : 'cancel');
      await this.yt.bells.delete({ postId: p.id });
    }
    // Ended (or the start was missed, or the creator went back to "scheduled"): the same message changes.
    if (p.messageId && (await this.yt.edit(guild, p.channelId, p.messageId, await this.yt.message(guild.id, look, ch, v, p.id, false))) === 'gone')
      await this.yt.posts.update({ id: p.id }, { messageId: null });
  }

  private async subscribers(links: YouTubeLink[]): Promise<void> {
    const chans = new Map((await this.yt.channels.find({ where: { subscribers: Not(IsNull()) } })).map((c) => [c.channelId, c]));
    for (const l of links) {
      const ch = chans.get(l.channelId);
      const guild = this.yt.client.guilds.cache.get(l.guildId);
      const m = reachedMilestone(Number(ch?.subscribers ?? 0), SUB_STEPS);
      if (!ch || !guild?.available || m <= Number(l.subMilestone)) continue;
      try {
        await this.yt.links.update({ id: l.id }, { subMilestone: String(m) });
        const s = await this.yt.settings(guild.id);
        const premium = await this.yt.premium.isPremium(guild.id);
        const to = l.discordChannelId ?? s.channelId;
        if (!s.enabled || !premium || !s.milestones || !to || !(await this.yt.runningLinks(guild.id, true)).some((x) => x.id === l.id)) continue;
        await this.yt.send(guild, to, {
          content: `🎉 **${defuse(ch.title)}** just reached **${compact(m)} subscribers** on YouTube!`,
          files: [new AttachmentBuilder(await this.yt.milestoneCard(guild.id, 'subscribers', m, ch, null), { name: 'youtube-subscribers.png' })],
        });
      } catch (e) {
        this.logger.warn(`YouTube subscribers ${l.guildId}: ${(e as Error).message}`);
      }
    }
  }
}
