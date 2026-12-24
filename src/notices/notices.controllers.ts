import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { CustomerGuard } from '../auth/customer.guard';
import { SessionGuard } from '../auth/session.guard';
import type { SessionUser } from '../auth/session.serializer';
import { GuildsService } from '../dashboard/guilds.service';
import { DevGuard } from '../dev-panel/dev.guard';
import { GuildNoticesService } from './guild-notices.service';
import { cleanSource, SiteStatsService } from './site-stats.service';

@Controller('api/guilds/:guildId/notices')
@UseGuards(SessionGuard, CustomerGuard)
export class NoticesController {
  constructor(
    private readonly notices: GuildNoticesService,
    private readonly guilds: GuildsService,
  ) {}

  @Get()
  async list(@Param('guildId') guildId: string, @Req() req: Request) {
    const user = (req as Request & { user: SessionUser }).user;
    const mine = await this.guilds.getUserGuilds(user.accessToken, user.refreshToken);
    if (!mine.some((g) => g.id === guildId)) throw new UnauthorizedException('No access to this server');
    const issues = await this.notices.openIssues(guildId);
    return { issues: issues.map((i) => ({ kind: i.kind, channelName: i.channelName, path: i.path })) };
  }
}

/**
 * Where people come from. `/api/add?src=topgg` is the link for bot lists and
 * ads: it counts the click and goes on to Discord. When INSTALL_REDIRECT_URL is
 * set (and registered in the Developer Portal), Discord sends the person back
 * to /api/add/done, which names the source of the install and opens the panel.
 */
@Controller('api')
export class SourcesController {
  constructor(
    private readonly stats: SiteStatsService,
    private readonly config: ConfigService,
  ) {}

  @Post('public/hit')
  @HttpCode(204)
  hit(@Body() body: { k?: string; s?: string; p?: string } | undefined): void {
    this.stats.add(body?.k === 'click' ? 'click' : 'visit', body?.s, body?.p);
  }

  @Get('add')
  @Header('Cache-Control', 'no-store')
  add(@Query('src') src: string | undefined, @Res() res: Response): void {
    const source = cleanSource(src);
    this.stats.add('click', source, '/');
    const q = new URLSearchParams({
      client_id: this.config.getOrThrow<string>('DISCORD_CLIENT_ID'),
      permissions: '8',
      integration_type: '0',
      scope: 'bot applications.commands',
    });
    const back = this.config.get<string>('INSTALL_REDIRECT_URL');
    if (back) {
      q.set('response_type', 'code');
      q.set('redirect_uri', back);
      q.set('state', source);
    }
    res.redirect(`https://discord.com/oauth2/authorize?${q.toString()}`);
  }

  @Get('add/done')
  @Header('Cache-Control', 'no-store')
  done(@Query('guild_id') guildId: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): void {
    const site = this.config.get<string>('FRONTEND_URL', '').replace(/\/$/, '');
    if (!guildId || !/^\d{17,20}$/.test(guildId)) return res.redirect(`${site}/`);
    void this.stats.attribute(guildId, cleanSource(state)).catch(() => null);
    res.redirect(`${site}/dashboard?guild=${guildId}`);
  }
}

@Controller('api/dev/sources')
@UseGuards(SessionGuard, DevGuard)
export class DevSourcesController {
  constructor(private readonly stats: SiteStatsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  report(@Query('days') days?: string) {
    return this.stats.report([7, 30, 90, 365].includes(Number(days)) ? Number(days) : 30);
  }
}
