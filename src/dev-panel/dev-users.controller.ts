import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Client } from 'discord.js';
import { Repository } from 'typeorm';

import { SessionGuard } from '../auth/session.guard';
import { GuildSubscription } from '../premium/entities/guild-subscription.entity';
import { Purchase } from '../store/entities/purchase.entity';
import { AdminAuditService } from './admin-audit.service';
import { DevGuard, RequireCapability, type DevRequest } from './dev.guard';
import { BlockedUser } from './entities/block.entities';
import { BotEvent } from './entities/bot-event.entity';
import { BotUserActivity } from './entities/bot-metrics.entities';

/** ТЗ этап 3: поиск пользователей, карточка и blacklist. */
@Controller('api/dev/users')
@UseGuards(SessionGuard, DevGuard)
@RequireCapability('userData')
export class DevUsersController {
  constructor(
    @Inject(Client) private readonly discord: Client,
    @InjectRepository(Purchase)
    private readonly purchaseRepo: Repository<Purchase>,
    @InjectRepository(GuildSubscription)
    private readonly subRepo: Repository<GuildSubscription>,
    @InjectRepository(BotEvent)
    private readonly eventRepo: Repository<BotEvent>,
    @InjectRepository(BotUserActivity)
    private readonly activityRepo: Repository<BotUserActivity>,
    @InjectRepository(BlockedUser)
    private readonly blockRepo: Repository<BlockedUser>,
    private readonly audit: AdminAuditService,
  ) {}

  /** Search by Discord ID or tag across guild owners and known buyers. */
  @Get('search')
  @Header('Cache-Control', 'no-store')
  async search(@Query('q') q?: string) {
    const query = q?.trim().toLowerCase();
    if (!query) throw new BadRequestException('q required');

    const hits = new Map<string, { userId: string; tag: string | null; avatarUrl: string | null; ownedGuilds: number }>();

    const add = (userId: string, tag?: string | null) => {
      const cached = this.discord.users.cache.get(userId);
      const row = hits.get(userId) ?? {
        userId,
        tag: tag ?? cached?.tag ?? null,
        avatarUrl: cached?.displayAvatarURL({ size: 64 }) ?? null,
        ownedGuilds: 0,
      };
      hits.set(userId, row);
    };

    // Exact id first — the common case when someone pastes an id from a ticket.
    if (/^\d{5,32}$/.test(query)) {
      const user = await this.discord.users.fetch(query).catch(() => null);
      add(query, user?.tag ?? null);
    }
    for (const guild of this.discord.guilds.cache.values()) {
      const owner = this.discord.users.cache.get(guild.ownerId);
      if (
        guild.ownerId === query ||
        owner?.tag?.toLowerCase().includes(query) ||
        owner?.username?.toLowerCase().includes(query)
      ) {
        add(guild.ownerId, owner?.tag ?? null);
      }
    }
    if (/^\d{5,32}$/.test(query)) {
      const purchases = await this.purchaseRepo.find({ where: { userId: query }, take: 1 });
      if (purchases.length) add(query);
    }

    // Count owned guilds for the ones we found.
    for (const row of hits.values()) {
      row.ownedGuilds = this.discord.guilds.cache.filter((g) => g.ownerId === row.userId).size;
    }
    return [...hits.values()].slice(0, 25);
  }

  @Get(':userId')
  @Header('Cache-Control', 'no-store')
  async card(@Param('userId') userId: string) {
    const user = await this.discord.users.fetch(userId).catch(() => null);
    const ownedGuilds = this.discord.guilds.cache.filter((g) => g.ownerId === userId);

    const [purchases, events, activity, blocked] = await Promise.all([
      this.purchaseRepo.find({ where: { userId }, order: { createdAt: 'DESC' } }),
      this.eventRepo.find({ where: { userId }, order: { createdAt: 'DESC' }, take: 25 }),
      this.activityRepo.findOne({ where: { userId } }),
      this.blockRepo.findOne({ where: { userId } }),
    ]);

    const guildIds = [...ownedGuilds.keys()];
    const subs = guildIds.length ? await this.subRepo.find() : [];
    const now = Date.now();

    return {
      userId,
      tag: user?.tag ?? null,
      avatarUrl: user?.displayAvatarURL({ size: 128 }) ?? null,
      blocked: blocked ? { reason: blocked.reason, at: blocked.createdAt } : null,
      firstSeenAt: activity?.firstSeenAt ?? null,
      lastSeenAt: activity?.lastSeenAt ?? null,
      ownedGuilds: [...ownedGuilds.values()].map((g) => {
        const sub = subs.find((s) => s.guildId === g.id);
        return {
          guildId: g.id,
          name: g.name,
          iconUrl: g.iconURL({ size: 64 }),
          members: g.memberCount ?? 0,
          premium: Boolean(
            sub?.active && (!sub.currentPeriodEnd || sub.currentPeriodEnd.getTime() > now),
          ),
        };
      }),
      purchases: purchases.map((p) => ({
        id: p.id,
        amount: p.amount,
        currency: p.currency,
        status: p.status,
        provider: p.provider,
        deployedGuildId: p.deployedGuildId,
        createdAt: p.createdAt,
      })),
      events: events.map((e) => ({
        id: e.id,
        kind: e.kind,
        guildId: e.guildId,
        guildName: e.guildName,
        amount: e.amount,
        currency: e.currency,
        meta: e.meta,
        createdAt: e.createdAt,
      })),
      errors: events.filter((e) => e.kind === 'error').length,
    };
  }

  /**
   * Blacklist. Enforced at dashboard login — the bot itself has no central
   * command gate yet, so this is deliberately scoped: it blocks the panel and
   * flags the user, it does not silence them in Discord.
   */
  @Post(':userId/block')
  @RequireCapability('write')
  async block(
    @Req() req: DevRequest,
    @Param('userId') userId: string,
    @Body() body: { reason?: string },
  ) {
    const user = await this.discord.users.fetch(userId).catch(() => null);
    await this.blockRepo.save(
      this.blockRepo.create({
        userId,
        userTag: user?.tag ?? null,
        reason: body?.reason?.slice(0, 500) ?? null,
        blockedBy: req.devUser!.discordId,
      }),
    );
    await this.audit.record(req, {
      action: 'user.block',
      objectType: 'user',
      objectId: userId,
      objectLabel: user?.tag ?? null,
      after: { reason: body?.reason ?? null },
    });
    return { ok: true };
  }

  @Post(':userId/unblock')
  @RequireCapability('write')
  async unblock(@Req() req: DevRequest, @Param('userId') userId: string) {
    await this.blockRepo.delete({ userId });
    await this.audit.record(req, { action: 'user.unblock', objectType: 'user', objectId: userId });
    return { ok: true };
  }
}
