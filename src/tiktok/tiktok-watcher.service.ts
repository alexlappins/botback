import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { AttachmentBuilder, type Guild } from 'discord.js';
import { In, IsNull, LessThan } from 'typeorm';

import type { TikTokAccount, TikTokLink, TikTokPost, TikTokSettings } from './entities/tiktok.entities';
import type { TikTokVideo } from './tiktok-api.service';
import { renderMilestoneCard, renderRecapCard, renderVideoCard } from './tiktok-cards';
import { TikTokService } from './tiktok.service';
import { FOLLOWER_MILESTONES, VIEW_MILESTONES, PULSE_HOURS, compact, defuse, pulseDue, reachedMilestone, spanText } from './tiktok.util';

const DAY = 86_400_000;
/** Never more than this many videos per server in one check. */
const MAX_PER_PASS = 3;
const PARALLEL = 4;
const RECAP_WEEKDAY = 0; // Sunday
const RECAP_HOUR = 17; // UTC

/** One request pair per account every 10 minutes feeds everything: new videos, live numbers, milestones, the counter. */
@Injectable()
export class TikTokWatcher {
  private readonly logger = new Logger(TikTokWatcher.name);
  private busy = false;

  constructor(private readonly tt: TikTokService) {}

  @Cron('30 3-59/10 * * * *', { name: 'tiktok.watch' })
  async watch(): Promise<void> {
    if (this.busy || !this.tt.api.configured()) return;
    this.busy = true;
    try {
      const links = (await this.tt.links.find()).filter((l) => this.tt.client.guilds.cache.get(l.guildId)?.available);
      if (!links.length) return;
      const byAccount = new Map<string, TikTokLink[]>();
      for (const l of links) byAccount.set(l.openId, [...(byAccount.get(l.openId) ?? []), l]);
      const accounts = await this.tt.accounts.find({ where: { openId: In([...byAccount.keys()]), status: 'active' } });
      const queue = [...accounts];
      await Promise.all(
        Array.from({ length: Math.min(PARALLEL, queue.length) }, async () => {
          for (let acc = queue.shift(); acc; acc = queue.shift()) {
            await this.checkAccount(acc, byAccount.get(acc.openId) ?? []).catch((e: Error) => this.logger.warn(`TikTok @${acc.username}: ${e.message}`));
          }
        }),
      );
      for (const id of new Set(links.map((l) => l.guildId))) {
        const guild = this.tt.client.guilds.cache.get(id);
        if (guild) await this.tt.updateCounter(guild).catch((e: Error) => this.logger.warn(`TikTok counter ${id}: ${e.message}`));
      }
    } catch (e) {
      this.logger.warn(`TikTok check failed: ${(e as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  private async checkAccount(acc: TikTokAccount, links: TikTokLink[]): Promise<void> {
    const videos = await this.tt.fetchAccount(acc);
    if (!videos) return;
    for (const link of links) {
      const guild = this.tt.client.guilds.cache.get(link.guildId);
      if (!guild) continue;
      try {
        const s = await this.tt.settings(guild.id);
        const premium = await this.tt.premium.isPremium(guild.id);
        if (!s.enabled || !(await this.tt.runningLinks(guild.id, premium)).some((l) => l.id === link.id)) continue;
        await this.postNew(guild, s, acc, link, videos, premium);
        await this.track(guild, s, acc, videos, premium);
        await this.followers(guild, s, acc, link, premium);
      } catch (e) {
        this.logger.warn(`TikTok @${acc.username} → ${guild.id}: ${(e as Error).message}`);
      }
    }
  }

  private async postNew(guild: Guild, s: TikTokSettings, acc: TikTokAccount, link: TikTokLink, videos: TikTokVideo[], premium: boolean): Promise<void> {
    if (!s.channelId) return;
    const from = Math.max(link.since.getTime(), Date.now() - DAY);
    const fresh = videos.filter((v) => v.createTime * 1000 > from);
    if (!fresh.length) return;
    const known = new Set(
      (await this.tt.posts.find({ where: { guildId: guild.id, videoId: In(fresh.map((v) => v.id)) }, select: { videoId: true } })).map((p) => p.videoId),
    );
    const todo = fresh
      .filter((v) => !known.has(v.id))
      .sort((a, b) => a.createTime - b.createTime)
      .slice(0, MAX_PER_PASS);
    for (const v of todo) {
      // The row goes in first: a restart in the middle can lose a post, but can never send it twice.
      const claim = await this.tt.posts
        .createQueryBuilder()
        .insert()
        .values({
          guildId: guild.id,
          openId: acc.openId,
          videoId: v.id,
          channelId: s.channelId,
          messageId: null,
          look: s.look,
          title: v.title,
          shareUrl: this.tt.watchUrl(acc, v),
          publishedAt: new Date(v.createTime * 1000),
          views: String(v.views),
          drawn: this.numbers(v),
          history: this.point([], v),
          milestone: reachedMilestone(v.views, VIEW_MILESTONES),
          editedAt: null,
        })
        .orIgnore()
        .returning('id')
        .execute();
      const id = (claim.raw as { id: string }[])[0]?.id;
      if (!id) continue;
      try {
        const messageId = await this.tt.send(guild, s.channelId, await this.tt.videoMessage(guild.id, s, acc, v, s.pulse));
        await this.tt.posts.update({ id }, { messageId });
        if (s.lastError) await this.setError(guild.id, s, null);
      } catch (e) {
        await this.tt.posts.delete({ id }); // next check tries again, until the video is a day old
        await this.setError(guild.id, s, (e as Error).message);
        return;
      }
    }
  }

  private async setError(guildId: string, s: TikTokSettings, text: string | null): Promise<void> {
    s.lastError = text?.slice(0, 200) ?? null;
    await this.tt.settingsRepo.update({ guildId }, { lastError: s.lastError });
  }

  private numbers(v: TikTokVideo): string {
    return [v.views, v.likes, v.comments, v.shares].map(compact).join('/');
  }

  /** Adds "now" to the views line; halves the old points when there are too many. */
  private point(h: [number, number][], v: TikTokVideo): [number, number][] {
    const sec = Math.max(1, Math.floor(Date.now() / 1000 - v.createTime));
    const last = h[h.length - 1];
    // TikTok sometimes corrects views down; the line only goes forward.
    if (last && v.views <= last[1]) return h;
    const next: [number, number][] = [...h, [sec, v.views]];
    return next.length > 60 ? next.filter((_, i) => i % 2 === 0 || i === next.length - 1) : next;
  }

  private async track(guild: Guild, s: TikTokSettings, acc: TikTokAccount, videos: TikTokVideo[], premium: boolean): Promise<void> {
    const posts = await this.tt.posts.find({ where: { guildId: guild.id, videoId: In(videos.map((v) => v.id)) } });
    for (const p of posts) {
      const v = videos.find((x) => x.id === p.videoId);
      if (!v) continue;
      const patch: Partial<TikTokPost> = {};
      const history = this.point(p.history, v);
      if (history !== p.history) Object.assign(patch, { history, views: String(v.views) });

      const drawn = this.numbers(v);
      if (
        s.pulse &&
        p.look === 'card' &&
        p.messageId &&
        drawn !== p.drawn &&
        pulseDue(p.postedAt, p.editedAt, Date.now(), PULSE_HOURS[premium ? 'premium' : 'free'])
      ) {
        const png = await renderVideoCard(this.tt.videoCard(acc, v, history, true), await this.tt.style(guild.id));
        const r = await this.tt.edit(guild, p.channelId, p.messageId, { files: [new AttachmentBuilder(png, { name: 'tiktok.png' })], attachments: [] });
        patch.editedAt = new Date();
        if (r === 'ok') patch.drawn = drawn;
        if (r === 'gone') patch.messageId = null;
      }

      const m = reachedMilestone(v.views, VIEW_MILESTONES);
      const hit = m > p.milestone;
      if (hit) patch.milestone = m;
      if (Object.keys(patch).length) await this.tt.posts.update({ id: p.id }, patch);
      if (hit && premium && s.milestones && s.channelId) {
        const png = await renderMilestoneCard(
          {
            kind: 'views',
            value: m,
            creator: acc.displayName,
            username: acc.username,
            avatarUrl: acc.avatarUrl,
            coverUrl: v.coverUrl,
            title: v.title,
            note: `in ${spanText(Date.now() - v.createTime * 1000)}`,
          },
          await this.tt.style(guild.id),
        );
        await this.tt
          .send(guild, s.channelId, {
            content: `🚀 **${defuse(acc.displayName)}**'s TikTok just passed **${compact(m)} views**!`,
            files: [new AttachmentBuilder(png, { name: 'tiktok-milestone.png' })],
            components: [this.tt.linkRow(this.tt.watchUrl(acc, v), 'Watch on TikTok') as never],
          })
          .catch((e: Error) => this.logger.warn(`TikTok milestone ${guild.id}: ${e.message}`));
      }
    }
  }

  private async followers(guild: Guild, s: TikTokSettings, acc: TikTokAccount, link: TikTokLink, premium: boolean): Promise<void> {
    const m = reachedMilestone(acc.followers, FOLLOWER_MILESTONES);
    if (m <= link.followerMilestone) return;
    // Claimed in the database first, so it is announced once.
    const r = await this.tt.links.update({ id: link.id, followerMilestone: LessThan(m) }, { followerMilestone: m });
    if (!r.affected || !premium || !s.milestones || !s.channelId) return;
    const next = FOLLOWER_MILESTONES.find((x) => x > m);
    const png = await renderMilestoneCard(
      {
        kind: 'followers',
        value: m,
        creator: acc.displayName,
        username: acc.username,
        avatarUrl: acc.avatarUrl,
        coverUrl: null,
        title: '',
        note: next ? `next stop: ${compact(next)}` : 'what a ride',
      },
      await this.tt.style(guild.id),
    );
    await this.tt.send(guild, s.channelId, {
      content: `🎉 **${defuse(acc.displayName)}** just reached **${compact(m)} followers** on TikTok!`,
      files: [new AttachmentBuilder(png, { name: 'tiktok-followers.png' })],
      components: acc.username ? [this.tt.linkRow(`https://www.tiktok.com/@${acc.username}`, 'Open the profile') as never] : [],
    });
  }

  /** Weekly recap, Sunday 17:00 UTC (checked hourly, so a restart does not skip it). */
  @Cron('0 6 * * * *', { name: 'tiktok.recap' })
  async recaps(now = new Date()): Promise<void> {
    if (!this.tt.api.configured() || now.getUTCDay() !== RECAP_WEEKDAY || now.getUTCHours() < RECAP_HOUR) return;
    const on = await this.tt.settingsRepo.find({ where: { enabled: true, recap: true } });
    for (const s of on) {
      const guild = this.tt.client.guilds.cache.get(s.guildId);
      if (!guild || !s.channelId || !(await this.tt.premium.isPremium(s.guildId))) continue;
      for (const link of await this.tt.runningLinks(s.guildId, true)) {
        if (now.getTime() - link.createdAt.getTime() < 3 * DAY || (link.recapAt && now.getTime() - link.recapAt.getTime() < 5 * DAY)) continue;
        await this.recap(guild, s, link, now).catch((e: Error) => this.logger.warn(`TikTok recap ${s.guildId}: ${e.message}`));
      }
    }
  }

  private async recap(guild: Guild, s: TikTokSettings, link: TikTokLink, now: Date): Promise<void> {
    const acc = await this.tt.accounts.findOne({ where: { openId: link.openId, status: 'active' } });
    if (!acc || !(await this.tt.fetchAccount(acc))) return;
    await this.tt.links.update({ id: link.id }, { recapAt: now });
    const d = await this.tt.recapData(acc);
    if (!d.best && !d.followersGained) return; // a quiet week is not news
    const png = await renderRecapCard(d, await this.tt.style(guild.id));
    await this.tt.send(guild, s.channelId, {
      content: `📅 **${defuse(acc.displayName)}**'s week on TikTok`,
      files: [new AttachmentBuilder(png, { name: 'tiktok-week.png' })],
    });
  }

  @Cron('15 * * * * *', { name: 'tiktok.lives' })
  async closeLives(): Promise<void> {
    const due = await this.tt.lives.find({ where: { endedAt: IsNull(), endsAt: LessThan(new Date()) }, take: 20 }).catch(() => []);
    for (const row of due) {
      // Discord outage: keep the post open and close it when the server is back.
      if (this.tt.client.guilds.cache.get(row.guildId)?.available === false) continue;
      await this.tt.endLive(row, true).catch((e: Error) => this.logger.warn(`TikTok live end: ${e.message}`));
    }
  }
}
