import { Body, Controller, Get, Header, Inject, NotFoundException, Param, Post, Put, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { Client, type Guild } from 'discord.js';
import type { Request, Response } from 'express';

import { CustomerGuard } from '../auth/customer.guard';
import { SessionGuard } from '../auth/session.guard';
import type { SessionUser } from '../auth/session.serializer';
import { GuildsService } from '../dashboard/guilds.service';
import { RecapService } from './recap.service';

@Controller('api/guilds/:guildId/recap')
@UseGuards(SessionGuard, CustomerGuard)
export class RecapController {
  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly recap: RecapService,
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
    const [premium, s] = await Promise.all([this.recap.premium.isPremium(guild.id), this.recap.settings(guild.id)]);
    return { premium, channelProblem: this.recap.channelProblem(guild, s.channelId), settings: { enabled: s.enabled, channelId: s.channelId, tz: s.tz, ...this.recap.when(s, premium) } };
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  async get(@Param('guildId') guildId: string, @Req() req: Request) {
    return this.payload(await this.guild(guildId, req));
  }

  @Put()
  async save(@Param('guildId') guildId: string, @Body() body: Record<string, unknown>, @Req() req: Request) {
    const guild = await this.guild(guildId, req);
    await this.recap.save(guild, body ?? {});
    return this.payload(guild);
  }

  @Get('preview')
  async preview(@Param('guildId') guildId: string, @Req() req: Request, @Res() res: Response) {
    const { png, sample } = await this.recap.preview(await this.guild(guildId, req));
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Sample', sample ? '1' : '0');
    res.end(png);
  }

  @Post('send')
  async send(@Param('guildId') guildId: string, @Req() req: Request) {
    await this.recap.sendNow(await this.guild(guildId, req));
    return { ok: true };
  }
}
