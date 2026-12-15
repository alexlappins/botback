import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Put,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Client } from 'discord.js';

import { CustomerGuard } from '../auth/customer.guard';
import { SessionGuard } from '../auth/session.guard';
import type { SessionUser } from '../auth/session.serializer';
import { GuildsService } from '../dashboard/guilds.service';
import { GoalsService, sanitizeGoal } from './goals.service';
import type { TicketState } from './ticket-renderer';
import { isGif } from '../cards/ticket-animation';

const STATES: TicketState[] = ['normal', 'last_step', 'gold', 'lucky', 'back', 'bye'];

/** Server goal + welcome-ticket options for the dashboard. */
@Controller('api/guilds/:guildId')
@UseGuards(SessionGuard, CustomerGuard)
export class GoalsController {
  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly goals: GoalsService,
    private readonly guilds: GuildsService,
  ) {}

  private async ensureAccess(guildId: string, req: Request): Promise<SessionUser> {
    const user = (req as Request & { user: SessionUser }).user;
    const list = await this.guilds.getUserGuilds(user.accessToken, user.refreshToken);
    if (!list.some((g) => g.id === guildId)) {
      throw new UnauthorizedException('No access to this guild');
    }
    return user;
  }

  private live(guildId: string): { members: number; boosts: number; name: string } {
    const guild = this.client.guilds.cache.get(guildId);
    return {
      members: guild?.memberCount ?? 0,
      boosts: guild?.premiumSubscriptionCount ?? 0,
      name: guild?.name ?? 'Your server',
    };
  }

  @Get('goal')
  async getGoal(@Param('guildId') guildId: string, @Req() req: Request) {
    await this.ensureAccess(guildId, req);
    return { goal: await this.goals.get(guildId), current: this.live(guildId) };
  }

  @Put('goal')
  async saveGoal(
    @Param('guildId') guildId: string,
    @Body() body: Record<string, unknown>,
    @Req() req: Request,
  ) {
    await this.ensureAccess(guildId, req);
    if (!body || typeof body !== 'object') throw new BadRequestException('Invalid body');
    return { goal: await this.goals.save(guildId, body), current: this.live(guildId) };
  }

  /** PNG of the ticket in a given state, drawn from the (unsaved) form values. */
  @Put('goal/preview')
  async preview(
    @Param('guildId') guildId: string,
    @Body() body: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const user = await this.ensureAccess(guildId, req);
    const state = STATES.includes(body?.state as TicketState) ? (body.state as TicketState) : 'normal';
    const live = this.live(guildId);
    const u = user as unknown as { username?: string; id?: string; avatar?: string | null };
    const avatarUrl =
      u.id && u.avatar ? `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=256` : null;
    try {
      const png = await this.goals.renderPreview(guildId, sanitizeGoal(body ?? {}), {
        state,
        serverName: live.name,
        memberCount: Math.max(1, live.members),
        boosts: live.boosts,
        username: u.username || 'new member',
        avatarUrl,
      });
      res.setHeader('Content-Type', isGif(png) ? 'image/gif' : 'image/png');
      res.setHeader('Cache-Control', 'no-store');
      res.end(png);
    } catch {
      throw new BadRequestException('Failed to render preview');
    }
  }
}
