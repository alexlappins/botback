import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Client, type Guild } from 'discord.js';
import { In } from 'typeorm';

import { CustomerGuard } from '../auth/customer.guard';
import { SessionGuard } from '../auth/session.guard';
import type { SessionUser } from '../auth/session.serializer';
import { GuildsService } from '../dashboard/guilds.service';
import { limitsFor } from '../premium/plan-limits';
import { DEFAULT_LIVE_TEMPLATE, DEFAULT_VIDEO_TEMPLATE, DEFAULT_YT_COUNTER, YouTubeService, type YtPreview } from './youtube.service';
import { YouTubeWatcher } from './youtube-watcher.service';
import { feedVideoIds } from './youtube.util';

const PREVIEWS: YtPreview[] = ['video', 'short', 'upcoming', 'live', 'ended', 'views', 'subscribers'];

/** Dashboard API of the YouTube page. */
@Controller('api/guilds/:guildId/youtube')
@UseGuards(SessionGuard, CustomerGuard)
export class YouTubeController {
  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly yt: YouTubeService,
    private readonly watcher: YouTubeWatcher,
    private readonly guilds: GuildsService,
  ) {}

  private async guild(guildId: string, req: Request): Promise<Guild> {
    const user = (req as Request & { user: SessionUser }).user;
    const list = await this.guilds.getUserGuilds(user.accessToken, user.refreshToken);
    if (!list.some((g) => g.id === guildId)) throw new UnauthorizedException('No access to this guild');
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) throw new NotFoundException('The bot is not on this server');
    return guild;
  }

  private async payload(guild: Guild) {
    const [links, s, premium] = await Promise.all([this.yt.guildLinks(guild.id), this.yt.settings(guild.id), this.yt.premium.isPremium(guild.id)]);
    const ids = links.map((l) => l.channelId);
    const chans = ids.length ? await this.yt.channels.find({ where: { channelId: In(ids) } }) : [];
    const posts = await this.yt.posts.find({ where: { guildId: guild.id }, order: { postedAt: 'DESC' }, take: 10 });
    const vids = posts.length ? await this.yt.videos.find({ where: { videoId: In(posts.map((p) => p.videoId)) } }) : [];
    const limit = limitsFor(premium).youtubeChannels;
    const { guildId: _g, counterChannelId: _c, updatedAt: _u, lastError, ...rest } = s; // eslint-disable-line @typescript-eslint/no-unused-vars
    return {
      configured: this.yt.api.configured(),
      premium,
      limit,
      lastError,
      settings: {
        ...rest,
        videoTemplate: s.videoTemplate ?? DEFAULT_VIDEO_TEMPLATE,
        liveTemplate: s.liveTemplate ?? DEFAULT_LIVE_TEMPLATE,
        counterFormat: s.counterFormat ?? DEFAULT_YT_COUNTER,
      },
      channels: links.flatMap((l, i) => {
        const c = chans.find((x) => x.channelId === l.channelId);
        return c
          ? [
              {
                id: l.id,
                channelId: c.channelId,
                title: c.title,
                handle: c.handle,
                avatarUrl: c.avatarUrl,
                subscribers: c.subscribers === null ? null : Number(c.subscribers),
                discordChannelId: l.discordChannelId,
                paused: i >= limit,
              },
            ]
          : [];
      }),
      posts: posts.flatMap((p) => {
        const v = vids.find((x) => x.videoId === p.videoId);
        return v
          ? [
              {
                id: p.id,
                title: v.title,
                url: this.yt.watchUrl(v),
                kind: v.kind,
                state: v.state,
                views: Number(v.views),
                viewers: v.viewers,
                startsAt: v.startsAt,
                publishedAt: v.publishedAt,
              },
            ]
          : [];
      }),
    };
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  async get(@Param('guildId') guildId: string, @Req() req: Request) {
    return this.payload(await this.guild(guildId, req));
  }

  @Put()
  async save(@Param('guildId') guildId: string, @Body() body: Record<string, unknown>, @Req() req: Request) {
    const guild = await this.guild(guildId, req);
    await this.yt.save(guild, body ?? {});
    return this.payload(guild);
  }

  @Post('channels')
  async add(@Param('guildId') guildId: string, @Body() body: { channel?: unknown }, @Req() req: Request) {
    const guild = await this.guild(guildId, req);
    const { channel } = await this.yt.add(guildId, body?.channel);
    // Pick up a stream that is already scheduled or running.
    void this.yt.api.feed(channel.channelId).then(
      (ids) => this.watcher.enqueue(ids.slice(0, 15)),
      () => null,
    );
    return this.payload(guild);
  }

  @Put('channels/:id')
  async move(@Param('guildId') guildId: string, @Param('id', ParseUUIDPipe) id: string, @Body() body: { discordChannelId?: unknown }, @Req() req: Request) {
    const guild = await this.guild(guildId, req);
    await this.yt.setLinkChannel(guild, id, body?.discordChannelId);
    return this.payload(guild);
  }

  @Delete('channels/:id')
  async remove(@Param('guildId') guildId: string, @Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    const guild = await this.guild(guildId, req);
    await this.yt.remove(guildId, id);
    return this.payload(guild);
  }

  @Get('preview/:kind')
  async preview(@Param('guildId') guildId: string, @Param('kind') kind: string, @Req() req: Request, @Res() res: Response) {
    await this.guild(guildId, req);
    if (!PREVIEWS.includes(kind as YtPreview)) throw new NotFoundException();
    const { png, sample } = await this.yt.preview(guildId, kind as YtPreview).catch(() => {
      throw new BadRequestException('Failed to render preview');
    });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Sample', sample ? '1' : '0');
    res.end(png);
  }

  @Post('test')
  async test(@Param('guildId') guildId: string, @Req() req: Request) {
    await this.yt.test(await this.guild(guildId, req));
    return { ok: true };
  }
}

/** Google's push hub: a GET confirms a subscription, a signed POST says "something changed on this channel". */
@Controller('api/youtube/webhook')
export class YouTubeWebhookController {
  constructor(
    private readonly yt: YouTubeService,
    private readonly watcher: YouTubeWatcher,
  ) {}

  @Get()
  async verify(@Query() q: Record<string, unknown>, @Res() res: Response) {
    const get = (k: string): string => {
      // Express turns "hub.mode" into a plain key; keep it to strings only.
      const v = q[k];
      return typeof v === 'string' ? v : '';
    };
    const id = /channel_id=(UC[\w-]{22})$/.exec(get('hub.topic'))?.[1];
    const mode = get('hub.mode');
    const channel = id ? await this.yt.channels.findOne({ where: { channelId: id } }) : null;
    // Only what we asked for: subscribe for followed channels, unsubscribe for the rest.
    if (!id || (mode === 'subscribe') !== Boolean(channel) || !['subscribe', 'unsubscribe'].includes(mode)) return res.status(404).end();
    if (channel) {
      const lease = Math.min(30 * 86_400, Math.max(3_600, Number(get('hub.lease_seconds')) || 432_000));
      await this.yt.channels.update({ channelId: id }, { leaseUntil: new Date(Date.now() + lease * 1000) });
    }
    return res.status(200).type('text/plain').send(get('hub.challenge'));
  }

  @Post()
  @HttpCode(204)
  push(@Body() body: unknown, @Headers('x-hub-signature') sig: string | undefined): void {
    // The hub expects 2xx even for a bad signature; such a body is simply ignored.
    if (!this.yt.api.configured() || !Buffer.isBuffer(body) || !this.yt.api.validPush(body, sig)) return;
    this.watcher.enqueue(feedVideoIds(body.toString('utf8')).slice(0, 50));
  }
}
