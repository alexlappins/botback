import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Client, type Guild } from 'discord.js';
import type { Response } from 'express';
import { In, Repository } from 'typeorm';

import { SessionGuard } from '../auth/session.guard';
import { GuildMessageStat } from '../dashboard/entities/overview-stats.entities';
import { GuildSubscription } from '../premium/entities/guild-subscription.entity';
import { PremiumPayment } from '../premium/entities/premium-payment.entity';
import { PremiumService } from '../premium/premium.service';
import { AdminAuditService } from './admin-audit.service';
import { BotEventsService } from './bot-events.service';
import { DevGuard, RequireCapability, type DevRequest } from './dev.guard';
import { BlockedGuild } from './entities/block.entities';
import { BotEvent } from './entities/bot-event.entity';
import { BotGuildActivity } from './entities/bot-metrics.entities';
import { GuildModulesService } from './guild-modules.service';

interface ServerRow {
  guildId: string;
  name: string;
  iconUrl: string | null;
  ownerId: string | null;
  ownerTag: string | null;
  members: number;
  installedAt: string | null;
  premium: boolean;
  premiumSource: string | null;
  premiumUntil: string | null;
  source: string | null;
  lastActiveAt: string | null;
  commands: number;
  messages7d: number;
  errors: number;
  status: 'active' | 'blocked' | 'removed';
}

/** ТЗ этап 3: список серверов, карточка сервера и действия над ним. */
@Controller('api/dev/servers')
@UseGuards(SessionGuard, DevGuard)
export class DevServersController {
  constructor(
    @Inject(Client) private readonly discord: Client,
    @InjectRepository(GuildSubscription)
    private readonly subRepo: Repository<GuildSubscription>,
    @InjectRepository(PremiumPayment)
    private readonly paymentRepo: Repository<PremiumPayment>,
    @InjectRepository(BotGuildActivity)
    private readonly activityRepo: Repository<BotGuildActivity>,
    @InjectRepository(GuildMessageStat)
    private readonly messageStatRepo: Repository<GuildMessageStat>,
    @InjectRepository(BotEvent)
    private readonly eventRepo: Repository<BotEvent>,
    @InjectRepository(BlockedGuild)
    private readonly blockRepo: Repository<BlockedGuild>,
    private readonly modules: GuildModulesService,
    private readonly premium: PremiumService,
    private readonly audit: AdminAuditService,
    private readonly events: BotEventsService,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async list(
    @Query('q') q?: string,
    @Query('premium') premiumFilter?: string,
    @Query('minMembers') minMembers?: string,
    @Query('inactiveDays') inactiveDays?: string,
    @Query('hasErrors') hasErrors?: string,
    @Query('source') source?: string,
  ): Promise<ServerRow[]> {
    const rows = await this.buildRows();
    const query = q?.trim().toLowerCase();
    const minSize = Number(minMembers) || 0;
    const inactive = Number(inactiveDays) || 0;
    const inactiveCutoff = inactive ? Date.now() - inactive * 86_400_000 : null;

    return rows.filter((r) => {
      if (query) {
        const hay = `${r.name} ${r.guildId} ${r.ownerId ?? ''} ${r.ownerTag ?? ''}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      if (premiumFilter === 'premium' && !r.premium) return false;
      if (premiumFilter === 'free' && r.premium) return false;
      if (minSize && r.members < minSize) return false;
      if (hasErrors === 'true' && r.errors === 0) return false;
      if (source && r.source !== source) return false;
      if (inactiveCutoff) {
        const last = r.lastActiveAt ? new Date(r.lastActiveAt).getTime() : 0;
        if (last > inactiveCutoff) return false;
      }
      return true;
    });
  }

  /** Same data as the table, as a CSV download (ТЗ: экспорт CSV). */
  @Get('export.csv')
  async exportCsv(@Res() res: Response) {
    const rows = await this.buildRows();
    const header = [
      'guild_id', 'name', 'owner_id', 'owner_tag', 'members', 'installed_at',
      'premium', 'premium_source', 'premium_until', 'source', 'last_active_at',
      'commands', 'messages_7d', 'errors', 'status',
    ];
    const body = rows.map((r) =>
      [
        r.guildId, r.name, r.ownerId ?? '', r.ownerTag ?? '', r.members, r.installedAt ?? '',
        r.premium ? 'yes' : 'no', r.premiumSource ?? '', r.premiumUntil ?? '', r.source ?? '',
        r.lastActiveAt ?? '', r.commands, r.messages7d, r.errors, r.status,
      ].map(csvCell).join(','),
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="servers.csv"');
    res.send([header.join(','), ...body].join('\n'));
  }

  @Get(':guildId')
  @Header('Cache-Control', 'no-store')
  async card(@Param('guildId') guildId: string) {
    const guild = this.discord.guilds.cache.get(guildId);
    const [sub, payments, modules, events, activity, blocked] = await Promise.all([
      this.subRepo.findOne({ where: { guildId } }),
      this.paymentRepo.find({ where: { guildId }, order: { createdAt: 'DESC' }, take: 25 }),
      this.modules.statusFor(guildId),
      this.eventRepo.find({ where: { guildId }, order: { createdAt: 'DESC' }, take: 25 }),
      this.activityRepo.findOne({ where: { guildId } }),
      this.blockRepo.findOne({ where: { guildId } }),
    ]);

    // A guild we have data for but are no longer in is still worth showing —
    // that is exactly the churn case someone will be investigating.
    if (!guild && !sub && !payments.length && !events.length) {
      throw new NotFoundException('Unknown guild');
    }

    const owner = guild ? await guild.fetchOwner().catch(() => null) : null;
    const now = Date.now();

    return {
      guildId,
      name: guild?.name ?? events.find((e) => e.guildName)?.guildName ?? guildId,
      iconUrl: guild?.iconURL({ size: 128 }) ?? null,
      present: Boolean(guild),
      blocked: blocked ? { reason: blocked.reason, at: blocked.createdAt } : null,
      owner: owner
        ? { id: owner.id, tag: owner.user.tag, avatarUrl: owner.user.displayAvatarURL({ size: 64 }) }
        : null,
      createdAt: guild ? new Date(guild.createdTimestamp).toISOString() : null,
      installedAt: guild?.joinedTimestamp ? new Date(guild.joinedTimestamp).toISOString() : null,
      members: guild?.memberCount ?? null,
      channels: guild?.channels.cache.size ?? null,
      roles: guild?.roles.cache.size ?? null,
      boostTier: guild?.premiumTier ?? null,
      subscription: sub
        ? {
            active: sub.active && (!sub.currentPeriodEnd || sub.currentPeriodEnd.getTime() > now),
            plan: sub.plan,
            source: sub.provider === 'stripe' ? 'stripe' : 'manual',
            externalId: sub.externalId,
            until: sub.currentPeriodEnd?.toISOString() ?? null,
            since: sub.createdAt.toISOString(),
          }
        : null,
      payments: payments.map((p) => ({
        id: p.id,
        provider: p.provider,
        kind: p.kind,
        amount: p.amount,
        currency: p.currency,
        periodEnd: p.periodEnd,
        adminName: p.adminName,
        createdAt: p.createdAt,
      })),
      modules,
      commands: activity?.commandsTotal ?? 0,
      lastActiveAt: activity?.lastActiveAt ?? null,
      events: events.map((e) => ({
        id: e.id,
        kind: e.kind,
        amount: e.amount,
        currency: e.currency,
        meta: e.meta,
        createdAt: e.createdAt,
      })),
      errors: events.filter((e) => e.kind === 'error').length,
    };
  }

  // ── Actions (role-gated, audited) ────────────────────────

  @Post(':guildId/premium/grant')
  @RequireCapability('premiumGrant')
  async grantPremium(
    @Req() req: DevRequest,
    @Param('guildId') guildId: string,
    @Body() body: { days?: number; reason?: string },
  ) {
    const days = Number(body?.days);
    if (!Number.isFinite(days) || days < 1 || days > 3650) {
      throw new BadRequestException('days must be between 1 and 3650');
    }
    const before = await this.subRepo.findOne({ where: { guildId } });
    const until = new Date(Date.now() + days * 86_400_000);
    const status = await this.premium.setPremium(guildId, true, {
      plan: 'premium',
      provider: 'manual',
      currentPeriodEnd: until,
    });
    await this.paymentRepo.save(
      this.paymentRepo.create({
        guildId,
        guildName: this.discord.guilds.cache.get(guildId)?.name ?? null,
        provider: 'manual',
        amount: 0,
        periodEnd: until,
        kind: 'grant',
        adminName: req.devUser!.displayName ?? req.devUser!.discordId,
      }),
    );
    await this.audit.record(req, {
      action: 'premium.grant',
      objectType: 'guild',
      objectId: guildId,
      objectLabel: this.discord.guilds.cache.get(guildId)?.name ?? null,
      before: before ? { active: before.active, until: before.currentPeriodEnd } : null,
      after: { active: true, until, days, reason: body?.reason ?? null },
    });
    return status;
  }

  @Post(':guildId/premium/revoke')
  @RequireCapability('premiumGrant')
  async revokePremium(
    @Req() req: DevRequest,
    @Param('guildId') guildId: string,
    @Body() body: { reason?: string },
  ) {
    const before = await this.subRepo.findOne({ where: { guildId } });
    if (!before?.active) throw new BadRequestException('No active subscription');
    const status = await this.premium.setPremium(guildId, false, {});
    await this.audit.record(req, {
      action: 'premium.revoke',
      objectType: 'guild',
      objectId: guildId,
      before: { active: true, until: before.currentPeriodEnd },
      after: { active: false, reason: body?.reason ?? null },
    });
    return status;
  }

  /**
   * Block: remember the guild, then leave. The row is what makes it stick —
   * `guildCreate` checks it and leaves again if someone re-invites the bot.
   */
  @Post(':guildId/block')
  @RequireCapability('write')
  async block(
    @Req() req: DevRequest,
    @Param('guildId') guildId: string,
    @Body() body: { reason?: string },
  ) {
    const guild = this.discord.guilds.cache.get(guildId);
    await this.blockRepo.save(
      this.blockRepo.create({
        guildId,
        guildName: guild?.name ?? null,
        reason: body?.reason?.slice(0, 500) ?? null,
        blockedBy: req.devUser!.discordId,
      }),
    );
    await guild?.leave().catch(() => null);
    await this.audit.record(req, {
      action: 'guild.block',
      objectType: 'guild',
      objectId: guildId,
      objectLabel: guild?.name ?? null,
      after: { reason: body?.reason ?? null },
    });
    return { ok: true, left: Boolean(guild) };
  }

  @Post(':guildId/unblock')
  @RequireCapability('write')
  async unblock(@Req() req: DevRequest, @Param('guildId') guildId: string) {
    await this.blockRepo.delete({ guildId });
    await this.audit.record(req, { action: 'guild.unblock', objectType: 'guild', objectId: guildId });
    return { ok: true };
  }

  @Post(':guildId/leave')
  @RequireCapability('write')
  async leave(@Req() req: DevRequest, @Param('guildId') guildId: string) {
    const guild = this.discord.guilds.cache.get(guildId);
    if (!guild) throw new NotFoundException('Bot is not on this guild');
    await guild.leave();
    await this.audit.record(req, {
      action: 'guild.leave',
      objectType: 'guild',
      objectId: guildId,
      objectLabel: guild.name,
    });
    return { ok: true };
  }

  @Post(':guildId/modules/:moduleKey/reset')
  @RequireCapability('dataDelete')
  async resetModule(
    @Req() req: DevRequest,
    @Param('guildId') guildId: string,
    @Param('moduleKey') moduleKey: string,
  ) {
    if (!GuildModulesService.keys().includes(moduleKey)) {
      throw new BadRequestException('Unknown module');
    }
    const before = await this.modules.statusFor(guildId);
    const result = await this.modules.reset(guildId, moduleKey);
    await this.audit.record(req, {
      action: 'guild.module_reset',
      objectType: 'guild',
      objectId: guildId,
      before: { module: moduleKey, state: before.find((m) => m.key === moduleKey) ?? null },
      after: { deleted: result.deleted },
    });
    return result;
  }

  @Post(':guildId/message-owner')
  @RequireCapability('write')
  async messageOwner(
    @Req() req: DevRequest,
    @Param('guildId') guildId: string,
    @Body() body: { message?: string },
  ) {
    const text = body?.message?.trim();
    if (!text) throw new BadRequestException('message required');
    const guild = this.discord.guilds.cache.get(guildId);
    if (!guild) throw new NotFoundException('Bot is not on this guild');
    const owner = await guild.fetchOwner();
    await owner.send(text.slice(0, 2000));
    await this.audit.record(req, {
      action: 'guild.message_owner',
      objectType: 'guild',
      objectId: guildId,
      objectLabel: guild.name,
      after: { to: owner.id, message: text.slice(0, 500) },
    });
    return { ok: true };
  }

  // ── Internals ────────────────────────────────────────────

  private async buildRows(): Promise<ServerRow[]> {
    const guilds = [...this.discord.guilds.cache.values()];
    const ids = guilds.map((g) => g.id);

    const [subs, activity, messages, errorCounts, blocks, installSources] = await Promise.all([
      this.subRepo.find(),
      ids.length ? this.activityRepo.find({ where: { guildId: In(ids) } }) : [],
      ids.length
        ? this.messageStatRepo
            .createQueryBuilder('s')
            .select('s.guild_id', 'guildId')
            .addSelect('SUM(s.count)::int', 'total')
            .where('s.guild_id IN (:...ids)', { ids })
            .andWhere('s.day >= :since', {
              since: new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10),
            })
            .groupBy('s.guild_id')
            .getRawMany<{ guildId: string; total: number }>()
        : [],
      this.eventRepo
        .createQueryBuilder('e')
        .select('e.guild_id', 'guildId')
        .addSelect('COUNT(*)::int', 'total')
        .where("e.kind = 'error'")
        .andWhere('e.created_at >= :since', { since: new Date(Date.now() - 30 * 86_400_000) })
        .groupBy('e.guild_id')
        .getRawMany<{ guildId: string; total: number }>(),
      this.blockRepo.find(),
      this.eventRepo
        .createQueryBuilder('e')
        .distinctOn(['e.guild_id'])
        .where("e.kind = 'install'")
        .orderBy('e.guild_id')
        .addOrderBy('e.created_at', 'DESC')
        .getMany(),
    ]);

    const now = Date.now();
    const subByGuild = new Map(subs.map((s) => [s.guildId, s]));
    const actByGuild = new Map(activity.map((a) => [a.guildId, a]));
    const msgByGuild = new Map(messages.map((m) => [m.guildId, m.total]));
    const errByGuild = new Map(errorCounts.map((e) => [e.guildId, e.total]));
    const blockedIds = new Map(blocks.map((b) => [b.guildId, b]));
    const sourceByGuild = new Map(installSources.map((e) => [e.guildId, e.source]));

    const rows: ServerRow[] = guilds.map((g) => this.toRow(g, {
      sub: subByGuild.get(g.id),
      activity: actByGuild.get(g.id),
      messages: msgByGuild.get(g.id) ?? 0,
      errors: errByGuild.get(g.id) ?? 0,
      source: sourceByGuild.get(g.id) ?? null,
      blocked: blockedIds.has(g.id),
      now,
    }));

    // Guilds the bot has left but that still have a subscription row — the
    // ones worth chasing, so they must not vanish from the table.
    for (const sub of subs) {
      if (rows.some((r) => r.guildId === sub.guildId)) continue;
      rows.push({
        guildId: sub.guildId,
        name: blockedIds.get(sub.guildId)?.guildName ?? sub.guildId,
        iconUrl: null,
        ownerId: null,
        ownerTag: null,
        members: 0,
        installedAt: null,
        premium: sub.active && (!sub.currentPeriodEnd || sub.currentPeriodEnd.getTime() > now),
        premiumSource: sub.provider === 'stripe' ? 'stripe' : 'manual',
        premiumUntil: sub.currentPeriodEnd?.toISOString() ?? null,
        source: sourceByGuild.get(sub.guildId) ?? null,
        lastActiveAt: actByGuild.get(sub.guildId)?.lastActiveAt?.toISOString() ?? null,
        commands: actByGuild.get(sub.guildId)?.commandsTotal ?? 0,
        messages7d: 0,
        errors: errByGuild.get(sub.guildId) ?? 0,
        status: blockedIds.has(sub.guildId) ? 'blocked' : 'removed',
      });
    }

    return rows.sort((a, b) => b.members - a.members);
  }

  private toRow(
    g: Guild,
    ctx: {
      sub?: GuildSubscription;
      activity?: BotGuildActivity;
      messages: number;
      errors: number;
      source: string | null;
      blocked: boolean;
      now: number;
    },
  ): ServerRow {
    const sub = ctx.sub;
    return {
      guildId: g.id,
      name: g.name,
      iconUrl: g.iconURL({ size: 64 }),
      ownerId: g.ownerId,
      ownerTag: this.discord.users.cache.get(g.ownerId)?.tag ?? null,
      members: g.memberCount ?? 0,
      installedAt: g.joinedTimestamp ? new Date(g.joinedTimestamp).toISOString() : null,
      premium: Boolean(
        sub?.active && (!sub.currentPeriodEnd || sub.currentPeriodEnd.getTime() > ctx.now),
      ),
      premiumSource: sub ? (sub.provider === 'stripe' ? 'stripe' : 'manual') : null,
      premiumUntil: sub?.currentPeriodEnd?.toISOString() ?? null,
      source: ctx.source,
      lastActiveAt: ctx.activity?.lastActiveAt?.toISOString() ?? null,
      commands: ctx.activity?.commandsTotal ?? 0,
      messages7d: ctx.messages,
      errors: ctx.errors,
      status: ctx.blocked ? 'blocked' : 'active',
    };
  }
}

function csvCell(value: unknown): string {
  const s = String(value ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
