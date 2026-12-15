import {
  BadRequestException,
  Controller,
  Get,
  Header,
  Param,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';

import { CustomerGuard } from '../auth/customer.guard';
import { SessionGuard } from '../auth/session.guard';
import type { SessionUser } from '../auth/session.serializer';
import { GuildsService } from './guilds.service';
import { OverviewService } from './overview.service';

/**
 * Dashboard Overview API. One fat endpoint for the page (polled every 30s)
 * plus a tiny /live one for the online counter (10s).
 * Panic/Quarantine actions live in the Security controller and are reused
 * from the UI as-is — no duplicate write paths.
 */
@Controller('api/guilds/:guildId')
@UseGuards(SessionGuard, CustomerGuard)
export class OverviewController {
  constructor(
    private readonly overview: OverviewService,
    private readonly guilds: GuildsService,
  ) {}

  private async ensureAccess(guildId: string, req: Request): Promise<void> {
    const user = (req as Request & { user: SessionUser }).user;
    const list = await this.guilds.getUserGuilds(user.accessToken, user.refreshToken, (tokens) => {
      user.accessToken = tokens.accessToken;
      user.refreshToken = tokens.refreshToken;
    });
    if (!list.some((g) => g.id === guildId)) throw new UnauthorizedException('No access to this guild');
  }

  @Get('overview')
  @Header('Cache-Control', 'no-store')
  async getOverview(
    @Param('guildId') guildId: string,
    @Query('period') period: string | undefined,
    @Query('emojiPeriod') emojiPeriod: string | undefined,
    @Req() req: Request,
  ) {
    await this.ensureAccess(guildId, req);
    try {
      return await this.overview.getOverview(
        guildId,
        period === 'all' ? 'all' : 'month',
        emojiPeriod === 'all' ? 'all' : 'month',
      );
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }

  @Get('insights')
  @Header('Cache-Control', 'no-store')
  async insights(@Param('guildId') guildId: string, @Req() req: Request) {
    await this.ensureAccess(guildId, req);
    try {
      return await this.overview.getInsights(guildId);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }

  @Get('live')
  @Header('Cache-Control', 'no-store')
  async live(@Param('guildId') guildId: string, @Req() req: Request) {
    await this.ensureAccess(guildId, req);
    return this.overview.liveStats(guildId);
  }
}
