import { Controller, Get, Header, Inject } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Client } from 'discord.js';
import { Repository } from 'typeorm';

import { BotUserActivity } from '../dev-panel/entities/bot-metrics.entities';

const CACHE_MS = 5 * 60_000;

/**
 * Unauthenticated numbers for the landing page (social proof). Cached in
 * memory: this is hit by every visitor and crawler, and the figures only
 * need to be roughly right.
 */
@Controller('api/public')
export class PublicStatsController {
  private cache: { at: number; value: Record<string, number> } | null = null;

  constructor(
    @Inject(Client) private readonly discord: Client,
    @InjectRepository(BotUserActivity)
    private readonly activityRepo: Repository<BotUserActivity>,
  ) {}

  @Get('stats')
  @Header('Cache-Control', 'public, max-age=300')
  async stats() {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.value;
    const guilds = this.discord.guilds.cache.size;
    // Reach, not "users": one person is counted once per server they share with the bot.
    const reach = this.discord.guilds.cache.reduce((acc, g) => acc + (g.memberCount ?? 0), 0);
    const uniqueUsers = await this.activityRepo.count().catch(() => 0);
    const value = { guilds, reach, uniqueUsers };
    this.cache = { at: Date.now(), value };
    return value;
  }
}
