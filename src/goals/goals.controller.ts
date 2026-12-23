import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { AttachmentBuilder, Client, type Guild, type TextChannel } from 'discord.js';

import { CustomerGuard } from '../auth/customer.guard';
import { SessionGuard } from '../auth/session.guard';
import type { SessionUser } from '../auth/session.serializer';
import { GuildsService } from '../dashboard/guilds.service';
import { LevelingService } from '../leveling/leveling.service';
import { PremiumService } from '../premium/premium.service';
import type { Goal } from './entities/goal.entity';
import { limitsFor, premiumRequired } from '../premium/plan-limits';
import { type GoalInput, type GuildCounters, GoalsEngine, MAX_ACTIVE_GOALS, goalValue, rewardText } from './goals-engine.service';

/** Dashboard API of the Premium "Goals" page. Reading is open to the server's admins; changes need Premium. */
@Controller('api/guilds/:guildId/goals')
@UseGuards(SessionGuard, CustomerGuard)
export class GoalsController {
  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly engine: GoalsEngine,
    private readonly guilds: GuildsService,
    private readonly premium: PremiumService,
    private readonly leveling: LevelingService,
  ) {}

  private async guild(guildId: string, req: Request): Promise<Guild> {
    const user = (req as Request & { user: SessionUser }).user;
    const list = await this.guilds.getUserGuilds(user.accessToken, user.refreshToken);
    if (!list.some((g) => g.id === guildId)) throw new UnauthorizedException('No access to this guild');
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) throw new NotFoundException('The bot is not on this server');
    return guild;
  }

  private dto(g: Goal, c: GuildCounters) {
    const value = goalValue(g, c);
    const target = Number(g.target);
    return {
      id: g.id,
      type: g.type,
      name: g.name,
      target,
      value,
      pct: Math.min(100, Math.floor((value / Math.max(1, target)) * 100)),
      countFrom: Number(g.baseline) > 0 ? 'now' : 'zero',
      deadlineAt: g.deadlineAt,
      rewardMultiplier: g.rewardMultiplier,
      rewardDays: g.rewardDays,
      rewardText: rewardText(g),
      closerRoleId: g.closerRoleId,
      rewardNote: g.rewardNote,
      topRoleId: g.topRoleId,
      topCount: g.topCount,
      xpGift: g.xpGift,
      channelId: g.channelId,
      announceMilestones: g.announceMilestones,
      announceReached: g.announceReached,
      boardEnabled: g.boardEnabled,
      onTicket: g.onTicket,
      afterReach: g.afterReach,
      manualValue: Number(g.manualValue),
      status: g.status,
      createdAt: g.createdAt,
      reachedAt: g.reachedAt,
      closedByName: g.closedByName,
    };
  }

  private async payload(guild: Guild) {
    const c = await this.engine.counters(guild);
    const [active, done] = await Promise.all([this.engine.active(guild.id), this.engine.history(guild.id, 20)]);
    const boost = this.leveling.getXpBoost(guild.id);
    return {
      premium: await this.premium.isPremium(guild.id),
      limit: (await this.premium.limits(guild.id)).goals,
      current: c,
      goals: active.map((g) => this.dto(g, c)),
      history: done.map((g) => this.dto(g, c)),
      xpBoost: boost ? { multiplier: boost.multiplier, until: boost.until } : null,
    };
  }

  @Get()
  async list(@Param('guildId') guildId: string, @Req() req: Request) {
    return this.payload(await this.guild(guildId, req));
  }

  @Post()
  async create(@Param('guildId') guildId: string, @Body() body: GoalInput, @Req() req: Request) {
    const guild = await this.guild(guildId, req);
    const premium = await this.premium.isPremium(guildId);
    const max = limitsFor(premium).goals;
    if ((await this.engine.active(guildId)).length >= max) {
      throw new BadRequestException(
        premium
          ? `A server can have up to ${max} active goals.`
          : premiumRequired(`The free plan runs ${max} goal at a time. Premium allows up to ${MAX_ACTIVE_GOALS}, with rewards.`, { limit: max }),
      );
    }
    if (body?.type === 'tiktok') {
      if (!premium) throw new BadRequestException(premiumRequired('TikTok follower goals are part of Premium.'));
      if ((await this.engine.counters(guild)).tiktok <= 0) throw new BadRequestException('Connect a TikTok account first (Stream → TikTok).');
    }
    const input = premium ? (body ?? {}) : GoalsEngine.stripPremiumInput(body ?? {});
    const goal = await this.engine.create(guild, input);
    void this.engine.checkGuild(guild, null).catch(() => null);
    return { id: goal.id, ...(await this.payload(guild)) };
  }

  /** PNG of the /goal card for unsaved form values. Declared before ":goalId" routes. */
  @Put('preview')
  async preview(@Param('guildId') guildId: string, @Body() body: GoalInput, @Req() req: Request, @Res() res: Response) {
    const guild = await this.guild(guildId, req);
    try {
      const png = await this.engine.previewCard(guild, body ?? {});
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store');
      res.end(png);
    } catch {
      throw new BadRequestException('Failed to render preview');
    }
  }

  @Put(':goalId')
  async update(
    @Param('guildId') guildId: string,
    @Param('goalId') goalId: string,
    @Body() body: GoalInput,
    @Req() req: Request,
  ) {
    const guild = await this.guild(guildId, req);
    const premium = await this.premium.isPremium(guildId);
    const input = premium ? (body ?? {}) : GoalsEngine.stripPremiumInput(body ?? {});
    const goal = await this.engine.update(guildId, goalId, input);
    if (!goal) throw new NotFoundException('Goal not found');
    void this.engine.checkGuild(guild, null).catch(() => null);
    return { id: goal.id, ...(await this.payload(guild)) };
  }

  @Delete(':goalId')
  async remove(@Param('guildId') guildId: string, @Param('goalId') goalId: string, @Req() req: Request) {
    const guild = await this.guild(guildId, req);
    if (!(await this.engine.remove(guildId, goalId))) throw new NotFoundException('Goal not found');
    return this.payload(guild);
  }

  /** Posts the goal card to the goal's channel so the admin sees it in Discord. */
  @Post(':goalId/test')
  async test(@Param('guildId') guildId: string, @Param('goalId') goalId: string, @Req() req: Request) {
    const guild = await this.guild(guildId, req);
    const goal = (await this.engine.running(guildId)).find((g) => g.id === goalId);
    if (!goal) throw new NotFoundException('Goal not found');
    const channel = goal.channelId ? guild.channels.cache.get(goal.channelId) : null;
    if (!channel?.isTextBased()) throw new BadRequestException('Pick a channel for announcements first.');
    const png = await this.engine.card(guild, goal);
    try {
      await (channel as TextChannel).send({ files: [new AttachmentBuilder(png, { name: 'goal.png' })] });
    } catch (e) {
      throw new BadRequestException(`Discord refused the message: ${(e as Error).message}`);
    }
    return { ok: true };
  }
}
