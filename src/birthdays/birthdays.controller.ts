import { Body, Controller, Get, Header, Inject, NotFoundException, Param, Post, Put, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { Client, type Guild } from 'discord.js';
import type { Request, Response } from 'express';
import { IsNull, Not } from 'typeorm';

import { CustomerGuard } from '../auth/customer.guard';
import { SessionGuard } from '../auth/session.guard';
import type { SessionUser } from '../auth/session.serializer';
import { GuildsService } from '../dashboard/guilds.service';
import { BirthdaysService, DEFAULT_TEXT } from './birthdays.service';

@Controller('api/guilds/:guildId/birthdays')
@UseGuards(SessionGuard, CustomerGuard)
export class BirthdaysController {
  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly birthdays: BirthdaysService,
    private readonly guilds: GuildsService,
  ) {}

  private async guild(guildId: string, req: Request): Promise<{ guild: Guild; user: SessionUser }> {
    const user = (req as Request & { user: SessionUser }).user;
    const list = await this.guilds.getUserGuilds(user.accessToken, user.refreshToken);
    if (!list.some((g) => g.id === guildId)) throw new UnauthorizedException('No access to this guild');
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) throw new NotFoundException('The bot is not on this server');
    return { guild, user };
  }

  private async payload(guild: Guild) {
    const [premium, s, count, next] = await Promise.all([
      this.birthdays.premium.isPremium(guild.id),
      this.birthdays.settings(guild.id),
      this.birthdays.rows.count({ where: { guildId: guild.id, day: Not(IsNull()) } }),
      this.birthdays.upcoming(guild.id, 8),
    ]);
    const members = next.length ? await guild.members.fetch({ user: next.map((n) => n.userId) }).catch(() => null) : null;
    return {
      premium,
      channelProblem: this.birthdays.channelProblem(guild, s.channelId),
      settings: { enabled: s.enabled, channelId: s.channelId, roleId: s.roleId, hour: s.hour, tz: s.tz, text: s.text ?? DEFAULT_TEXT, xpGift: s.xpGift },
      roles: [...guild.roles.cache.values()]
        .filter((r) => r.id !== guild.id && !r.managed)
        .sort((a, b) => b.position - a.position)
        .map((r) => ({ id: r.id, name: r.name, problem: this.birthdays.roleProblem(guild, r) })),
      count,
      next: next.map((n) => ({ day: n.day, month: n.month, days: n.days, name: members?.get(n.userId)?.displayName ?? null, avatarUrl: members?.get(n.userId)?.displayAvatarURL({ extension: 'png', size: 64 }) ?? null })),
    };
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  async get(@Param('guildId') guildId: string, @Req() req: Request) {
    return this.payload((await this.guild(guildId, req)).guild);
  }

  @Put()
  async save(@Param('guildId') guildId: string, @Body() body: Record<string, unknown>, @Req() req: Request) {
    const { guild } = await this.guild(guildId, req);
    await this.birthdays.save(guild, body ?? {});
    return this.payload(guild);
  }

  @Get('preview')
  async preview(@Param('guildId') guildId: string, @Req() req: Request, @Res() res: Response) {
    const { guild, user } = await this.guild(guildId, req);
    const png = await this.birthdays.preview(guild, user.id);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.end(png);
  }

  @Post('invite')
  async invite(@Param('guildId') guildId: string, @Req() req: Request) {
    await this.birthdays.invite((await this.guild(guildId, req)).guild);
    return { ok: true };
  }
}
