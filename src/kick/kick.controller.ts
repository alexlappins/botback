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
import { KICK_EVENT, KickApiService, kickDate } from './kick-api.service';
import { DEFAULT_KICK_COUNTER, DEFAULT_KICK_TEMPLATE, KickService } from './kick.service';
import { KickWatcher } from './kick-watcher.service';

/** Dashboard API of the Kick page. */
@Controller('api/guilds/:guildId/kick')
@UseGuards(SessionGuard, CustomerGuard)
export class KickController {
  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly kick: KickService,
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
    const [links, s, premium] = await Promise.all([this.kick.guildLinks(guild.id), this.kick.settings(guild.id), this.kick.premium.isPremium(guild.id)]);
    const ids = links.map((l) => l.userId);
    const chans = ids.length ? await this.kick.channels.find({ where: { userId: In(ids) } }) : [];
    const streams = ids.length ? await this.kick.streams.find({ where: { userId: In(ids) }, order: { startedAt: 'DESC' } }) : [];
    const limit = limitsFor(premium).kickChannels;
    const { guildId: _g, counterChannelId: _c, updatedAt: _u, lastError, ...rest } = s; // eslint-disable-line @typescript-eslint/no-unused-vars
    return {
      configured: this.kick.api.configured(),
      premium,
      limit,
      lastError,
      settings: { ...rest, template: s.template ?? DEFAULT_KICK_TEMPLATE, counterFormat: s.counterFormat ?? DEFAULT_KICK_COUNTER },
      channels: links.flatMap((l, i) => {
        const c = chans.find((x) => x.userId === l.userId);
        const v = streams.find((x) => x.userId === l.userId && !x.endedAt);
        return c
          ? [
              {
                id: l.id,
                slug: c.slug,
                name: c.name || c.slug,
                avatarUrl: c.avatarUrl,
                subscribers: c.subscribers,
                discordChannelId: l.discordChannelId,
                games: l.games,
                paused: i >= limit,
                live: v ? { title: v.title, category: v.category, viewers: v.viewers, startedAt: v.startedAt } : null,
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
    await this.kick.save(guild, body ?? {});
    return this.payload(guild);
  }

  @Post('channels')
  async add(@Param('guildId') guildId: string, @Body() body: { channel?: unknown }, @Req() req: Request) {
    const guild = await this.guild(guildId, req);
    await this.kick.add(guildId, body?.channel);
    return this.payload(guild);
  }

  @Put('channels/:id')
  async edit(@Param('guildId') guildId: string, @Param('id', ParseUUIDPipe) id: string, @Body() body: Record<string, unknown>, @Req() req: Request) {
    const guild = await this.guild(guildId, req);
    await this.kick.editLink(guild, id, body ?? {});
    return this.payload(guild);
  }

  @Delete('channels/:id')
  async remove(@Param('guildId') guildId: string, @Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    const guild = await this.guild(guildId, req);
    await this.kick.remove(guildId, id);
    return this.payload(guild);
  }

  @Get('preview/:kind')
  async preview(@Param('guildId') guildId: string, @Param('kind') kind: string, @Req() req: Request, @Res() res: Response) {
    await this.guild(guildId, req);
    if (kind !== 'live' && kind !== 'ended') throw new NotFoundException();
    const { png, sample } = await this.kick.preview(guildId, kind).catch(() => {
      throw new BadRequestException('Failed to render preview');
    });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Sample', sample ? '1' : '0');
    res.end(png);
  }

  @Post('test')
  async test(@Param('guildId') guildId: string, @Req() req: Request) {
    await this.kick.test(await this.guild(guildId, req));
    return { ok: true };
  }
}

/** Kick's webhook, signed with Kick's key. */
@Controller('api/kick/webhook')
export class KickWebhookController {
  constructor(
    private readonly api: KickApiService,
    private readonly watcher: KickWatcher,
  ) {}

  @Post()
  @HttpCode(200)
  async push(@Body() body: unknown, @Headers() h: Record<string, string | undefined>): Promise<void> {
    if (!this.api.configured() || !Buffer.isBuffer(body)) return;
    const messageId = h['kick-event-message-id'] ?? '';
    if (h['kick-event-type'] !== KICK_EVENT) return;
    if (!(await this.api.validHook(messageId, h['kick-event-message-timestamp'] ?? '', body, h['kick-event-signature'] ?? '')))
      throw new UnauthorizedException();
    let p: { broadcaster?: { user_id?: unknown }; is_live?: unknown; title?: unknown; started_at?: unknown; ended_at?: unknown };
    try {
      p = JSON.parse(body.toString('utf8')) as typeof p;
    } catch {
      return;
    }
    const userId = p.broadcaster?.user_id;
    if (typeof userId !== 'number' && typeof userId !== 'string') return;
    // Answer first: Kick waits for the 200, the post can take a few seconds.
    void this.watcher.news(messageId, {
      userId: String(userId),
      live: p.is_live === true,
      title: typeof p.title === 'string' ? p.title : '',
      startedAt: kickDate(p.started_at),
      endedAt: kickDate(p.ended_at),
    });
  }
}
