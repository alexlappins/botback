import { BadRequestException, Body, Controller, Delete, Get, Header, Inject, NotFoundException, Param, ParseUUIDPipe, Post, Put, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { Client, type Guild } from 'discord.js';
import type { Request, Response } from 'express';

import { CustomerGuard } from '../auth/customer.guard';
import { SessionGuard } from '../auth/session.guard';
import type { SessionUser } from '../auth/session.serializer';
import { GuildsService } from '../dashboard/guilds.service';
import { limitsFor } from '../premium/plan-limits';
import { PollsService, cleanPoll } from './polls.service';

@Controller('api/guilds/:guildId/polls')
@UseGuards(SessionGuard, CustomerGuard)
export class PollsController {
  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly polls: PollsService,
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
    const guildId = guild.id;
    const [premium, s, live, ended] = await Promise.all([
      this.polls.premium.isPremium(guildId),
      this.polls.settings(guildId),
      this.polls.polls.find({ where: { guildId, status: 'live' }, order: { number: 'DESC' }, take: 50 }),
      this.polls.polls.find({ where: { guildId, status: 'ended' }, order: { number: 'DESC' }, take: 20 }),
    ]);
    const rows = await Promise.all(
      [...live, ...ended].map(async (p) => ({
        id: p.id,
        number: p.number,
        question: p.question,
        options: p.options,
        channelId: p.channelId,
        messageId: p.messageId,
        status: p.status,
        anonymous: p.anonymous,
        multiple: p.multiple,
        endsAt: p.endsAt,
        endedAt: p.endedAt,
        ...(await this.polls.tally(p)),
      })),
    );
    return {
      premium,
      limit: limitsFor(premium).pollsActive,
      settings: { managerRoleIds: s.managerRoleIds, weights: s.weights, streamEnabled: s.streamEnabled, streamDraft: s.streamDraft },
      polls: rows,
    };
  }

  private async one(guildId: string, id: string) {
    const p = await this.polls.polls.findOne({ where: { id, guildId } });
    if (!p) throw new NotFoundException('Poll not found');
    return p;
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  async get(@Param('guildId') guildId: string, @Req() req: Request) {
    return this.payload(await this.guild(guildId, req));
  }

  @Put('settings')
  async settings(@Param('guildId') guildId: string, @Body() body: Record<string, unknown>, @Req() req: Request) {
    const guild = await this.guild(guildId, req);
    await this.polls.saveSettings(guild, body ?? {});
    return this.payload(guild);
  }

  @Post()
  async create(@Param('guildId') guildId: string, @Body() body: Record<string, unknown>, @Req() req: Request) {
    const guild = await this.guild(guildId, req);
    await this.polls.create(guild, cleanPoll(body ?? {}));
    return this.payload(guild);
  }

  @Post('preview')
  async preview(@Param('guildId') guildId: string, @Body() body: Record<string, unknown>, @Req() req: Request, @Res() res: Response) {
    await this.guild(guildId, req);
    const draft = cleanPoll(body ?? {});
    const png = await this.polls.preview(guildId, draft).catch(() => {
      throw new BadRequestException('Failed to render preview');
    });
    res.status(200).setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.end(png);
  }

  @Post(':id/end')
  async end(@Param('guildId') guildId: string, @Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    const guild = await this.guild(guildId, req);
    await this.polls.end(await this.one(guildId, id));
    return this.payload(guild);
  }

  @Delete(':id')
  async remove(@Param('guildId') guildId: string, @Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    const guild = await this.guild(guildId, req);
    await this.polls.remove(await this.one(guildId, id));
    return this.payload(guild);
  }
}
