import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, createHmac, timingSafeEqual } from 'crypto';

import { type ChannelRef, feedVideoIds, isoSeconds } from './youtube.util';

export interface YtChannelInfo {
  id: string;
  title: string;
  handle: string;
  avatarUrl: string | null;
  subscribers: number | null;
}
export interface YtVideoInfo {
  id: string;
  channelId: string;
  title: string;
  thumbUrl: string | null;
  publishedAt: Date;
  duration: number;
  broadcast: 'none' | 'upcoming' | 'live';
  scheduledAt: Date | null;
  startedAt: Date | null;
  endedAt: Date | null;
  viewers: number;
  views: number;
  likes: number | null;
  comments: number | null;
  tagged: boolean;
}

type Dict = Record<string, unknown>;
const obj = (v: unknown): Dict => (v && typeof v === 'object' ? (v as Dict) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
const date = (v: unknown): Date | null => (str(v) && !Number.isNaN(Date.parse(str(v))) ? new Date(str(v)) : null);

/** Daily allowance is 10 000 units; the "nice to have" calls stop first. */
const SOFT_LIMIT = 7_500;
const HARD_LIMIT = 9_700;

/** YouTube Data API v3 (API key, read only) + Google's push hub + public channel feeds. */
@Injectable()
export class YouTubeApiService {
  private readonly logger = new Logger(YouTubeApiService.name);
  private day = '';
  private used = 0;

  constructor(private readonly config: ConfigService) {}

  private get key(): string {
    return this.config.get<string>('YOUTUBE_API_KEY', '');
  }
  configured(): boolean {
    return Boolean(this.key);
  }

  /** Quota resets at midnight Pacific time. */
  private spend(): void {
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    if (day !== this.day) {
      if (this.day) this.logger.log(`YouTube quota used on ${this.day}: ${this.used}`);
      this.day = day;
      this.used = 0;
    }
    if (this.used >= HARD_LIMIT) throw new Error('YouTube daily quota is used up');
    this.used += 1;
  }
  /** false = keep the rest of today's quota for new videos and streams. */
  roomForExtras(): boolean {
    return this.used < SOFT_LIMIT;
  }

  private async call(method: string, params: Record<string, string>): Promise<Dict[]> {
    this.spend();
    const base = this.config.get<string>('YOUTUBE_API_BASE', 'https://www.googleapis.com/youtube/v3');
    // The key travels in a header, so it never lands in a log with the address.
    const res = await fetch(`${base}/${method}?${new URLSearchParams(params)}`, {
      headers: { 'X-Goog-Api-Key': this.key },
      signal: AbortSignal.timeout(15_000),
    });
    const body = obj(await res.json().catch(() => ({})));
    if (!res.ok) {
      const reason = str(obj((obj(body.error).errors as unknown[] | undefined)?.[0]).reason) || `http_${res.status}`;
      throw new Error(`YouTube ${method}: ${reason}`);
    }
    return Array.isArray(body.items) ? (body.items as Dict[]) : [];
  }

  private channelInfo(c: Dict): YtChannelInfo {
    const sn = obj(c.snippet);
    const st = obj(c.statistics);
    const th = obj(sn.thumbnails);
    const url = str(sn.customUrl);
    return {
      id: str(c.id),
      title: str(sn.title).slice(0, 120),
      handle: url.startsWith('@') ? url.slice(0, 64) : '',
      avatarUrl: str(obj(th.high).url) || str(obj(th.medium).url) || str(obj(th.default).url) || null,
      subscribers: st.hiddenSubscriberCount === true || st.subscriberCount === undefined ? null : num(st.subscriberCount),
    };
  }

  async findChannel(ref: ChannelRef): Promise<YtChannelInfo | null> {
    const q: Record<string, string> = 'id' in ref ? { id: ref.id } : 'handle' in ref ? { forHandle: `@${ref.handle}` } : { forUsername: ref.user };
    const [c] = await this.call('channels', { part: 'snippet,statistics', ...q });
    return c ? this.channelInfo(c) : null;
  }

  async channels(ids: string[]): Promise<YtChannelInfo[]> {
    const out: YtChannelInfo[] = [];
    for (let i = 0; i < ids.length; i += 50) {
      out.push(
        ...(await this.call('channels', { part: 'snippet,statistics', id: ids.slice(i, i + 50).join(','), maxResults: '50' })).map((c) => this.channelInfo(c)),
      );
    }
    return out;
  }

  /** Up to 50 videos per unit. A video missing from the answer was deleted or made private. */
  async videos(ids: string[]): Promise<YtVideoInfo[]> {
    const out: YtVideoInfo[] = [];
    for (let i = 0; i < ids.length; i += 50) {
      const items = await this.call('videos', {
        part: 'snippet,contentDetails,statistics,liveStreamingDetails',
        id: ids.slice(i, i + 50).join(','),
        maxResults: '50',
      });
      for (const v of items) {
        const sn = obj(v.snippet);
        const st = obj(v.statistics);
        const lv = obj(v.liveStreamingDetails);
        const th = obj(sn.thumbnails);
        const b = str(sn.liveBroadcastContent);
        out.push({
          id: str(v.id),
          channelId: str(sn.channelId),
          title: str(sn.title).slice(0, 200),
          // maxres/medium are 16:9; high/default come with black bars.
          thumbUrl: str(obj(th.maxres).url) || str(obj(th.medium).url) || str(obj(th.high).url) || null,
          publishedAt: date(sn.publishedAt) ?? new Date(),
          duration: isoSeconds(obj(v.contentDetails).duration),
          broadcast: b === 'live' || b === 'upcoming' ? b : 'none',
          scheduledAt: date(lv.scheduledStartTime),
          startedAt: date(lv.actualStartTime),
          endedAt: date(lv.actualEndTime),
          viewers: num(lv.concurrentViewers),
          views: num(st.viewCount),
          likes: st.likeCount === undefined ? null : num(st.likeCount),
          comments: st.commentCount === undefined ? null : num(st.commentCount),
          tagged: /#shorts?\b/i.test(`${str(sn.title)} ${str(sn.description)}`),
        });
      }
    }
    return out;
  }

  /** The channel's own Shorts list. Any failure = "not a Short": an ordinary video is the safer guess. */
  async isShort(channelId: string, videoId: string): Promise<boolean> {
    try {
      return (await this.call('playlistItems', { part: 'id', playlistId: `UUSH${channelId.slice(2)}`, videoId, maxResults: '1' })).length > 0;
    } catch {
      return false;
    }
  }

  // ── Push hub and feeds (no quota) ───────────────────────

  topic(channelId: string): string {
    return `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
  }
  private hubSecret(): string {
    return createHash('sha256').update(`youtube-hub:${this.key}`).digest('hex');
  }
  async hub(mode: 'subscribe' | 'unsubscribe', channelId: string): Promise<void> {
    const callback = `${this.config.get<string>('PUBLIC_BASE_URL', '').replace(/\/$/, '')}/api/youtube/webhook`;
    const res = await fetch(this.config.get<string>('YOUTUBE_HUB', 'https://pubsubhubbub.appspot.com/subscribe'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        'hub.mode': mode,
        'hub.topic': this.topic(channelId),
        'hub.callback': callback,
        'hub.verify': 'async',
        'hub.secret': this.hubSecret(),
        'hub.lease_seconds': '432000',
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status >= 300) throw new Error(`hub ${mode}: ${res.status}`);
  }
  validPush(body: Buffer, header: string | undefined): boolean {
    const m = /^(sha1|sha256)=([0-9a-f]+)$/i.exec(header ?? '');
    if (!m) return false;
    const a = Buffer.from(m[2].toLowerCase());
    const b = Buffer.from(createHmac(m[1].toLowerCase(), this.hubSecret()).update(body).digest('hex'));
    return a.length === b.length && timingSafeEqual(a, b);
  }
  /** Newest ids from the public feed: a safety net for lost pushes. */
  async feed(channelId: string): Promise<string[]> {
    const base = this.config.get<string>('YOUTUBE_FEED', 'https://www.youtube.com/feeds/videos.xml');
    const res = await fetch(`${base}?channel_id=${channelId}`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`feed ${res.status}`);
    return feedVideoIds(await res.text());
  }
}
