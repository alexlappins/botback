import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Request } from 'express';
import { Client, type Guild } from 'discord.js';
import { Repository } from 'typeorm';

import { CustomerGuard } from '../auth/customer.guard';
import { SessionGuard } from '../auth/session.guard';
import type { SessionUser } from '../auth/session.serializer';
import { GuildsService } from '../dashboard/guilds.service';
import {
  AUTOMOD_RULES,
  type AutomodAction,
  type AutomodRule,
  MOD_ACTIONS,
  ModAppeal,
  ModCase,
  ModReport,
  type ModSettings,
  type Severity,
} from './entities/moderation.entities';
import { WORD_PRESETS } from './moderation.defaults';
import { ModerationService } from './moderation.service';

const SNOWFLAKE = /^\d{17,20}$/;
const ACTIONS: AutomodAction[] = ['delete', 'delete_warn', 'timeout_10m', 'timeout_1h', 'kick'];
const SEVERITIES: Severity[] = ['light', 'medium', 'heavy'];

const ids = (v: unknown, max = 50): string[] =>
  Array.isArray(v) ? [...new Set(v.map(String).filter((x) => SNOWFLAKE.test(x)))].slice(0, max) : [];
const idOrNull = (v: unknown): string | null => (typeof v === 'string' && SNOWFLAKE.test(v) ? v : null);
const int = (v: unknown, min: number, max: number, def: number): number => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};
const strs = (v: unknown, maxItems: number, maxLen: number): string[] =>
  Array.isArray(v) ? [...new Set(v.map((x) => String(x).trim().slice(0, maxLen)).filter(Boolean))].slice(0, maxItems) : [];

/** Dashboard API for the Moderation page. */
@Controller('api/guilds/:guildId/moderation')
@UseGuards(SessionGuard, CustomerGuard)
export class ModerationController {
  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly mod: ModerationService,
    private readonly guilds: GuildsService,
    @InjectRepository(ModCase) private readonly caseRepo: Repository<ModCase>,
    @InjectRepository(ModReport) private readonly reportRepo: Repository<ModReport>,
    @InjectRepository(ModAppeal) private readonly appealRepo: Repository<ModAppeal>,
  ) {}

  private async guild(guildId: string, req: Request): Promise<{ guild: Guild; user: SessionUser }> {
    const user = (req as Request & { user: SessionUser }).user;
    const list = await this.guilds.getUserGuilds(user.accessToken, user.refreshToken);
    if (!list.some((g) => g.id === guildId)) throw new UnauthorizedException('No access to this guild');
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) throw new NotFoundException('The bot is not on this server');
    return { guild, user };
  }

  private actorTag(user: SessionUser): string {
    const u = user as unknown as { username?: string; globalName?: string; id?: string };
    return (u.globalName || u.username || 'Dashboard').slice(0, 60);
  }

  @Get('settings')
  async getSettings(@Param('guildId') guildId: string, @Req() req: Request) {
    await this.guild(guildId, req);
    return { settings: await this.mod.getSettings(guildId), presets: WORD_PRESETS };
  }

  @Put('settings')
  async putSettings(@Param('guildId') guildId: string, @Body() body: Record<string, unknown>, @Req() req: Request) {
    await this.guild(guildId, req);
    const cur = await this.mod.getSettings(guildId);
    const p: Partial<ModSettings> = {};
    if ('enabled' in body) p.enabled = !!body.enabled;
    if ('logChannelId' in body) p.logChannelId = idOrNull(body.logChannelId);
    if ('modRoleIds' in body) p.modRoleIds = ids(body.modRoleIds);
    if ('adminRoleIds' in body) p.adminRoleIds = ids(body.adminRoleIds);
    if ('dmEnabled' in body) p.dmEnabled = !!body.dmEnabled;
    if ('dmTemplate' in body) p.dmTemplate = typeof body.dmTemplate === 'string' && body.dmTemplate.trim() ? body.dmTemplate.slice(0, 1500) : null;
    if ('reasons' in body) p.reasons = strs(body.reasons, 25, 100);
    if ('weightLight' in body) p.weightLight = int(body.weightLight, 0, 50, 1);
    if ('weightMedium' in body) p.weightMedium = int(body.weightMedium, 0, 50, 2);
    if ('weightHeavy' in body) p.weightHeavy = int(body.weightHeavy, 0, 50, 4);
    if ('decayDays' in body) p.decayDays = int(body.decayDays, 0, 365, 30);
    if ('ladder' in body) {
      if (!Array.isArray(body.ladder)) throw new BadRequestException('ladder must be a list');
      p.ladder = body.ladder.slice(0, 8).map((x) => {
        const s = x as Record<string, unknown>;
        const action = s.action === 'ban' || s.action === 'kick' ? s.action : 'timeout';
        return { points: int(s.points, 1, 500, 3), action, minutes: action === 'kick' ? 0 : int(s.minutes, 0, 525_600, 60) };
      });
    }
    if ('automod' in body && body.automod && typeof body.automod === 'object') {
      const next = { ...cur.automod };
      for (const k of AUTOMOD_RULES) {
        const r = (body.automod as Record<string, Partial<AutomodRule>>)[k];
        if (!r) continue;
        const prev = next[k] ?? { on: false, action: 'delete', severity: 'light', opts: {} };
        next[k] = {
          on: r.on === undefined ? prev.on : !!r.on,
          action: ACTIONS.includes(r.action as AutomodAction) ? (r.action as AutomodAction) : prev.action,
          severity: SEVERITIES.includes(r.severity as Severity) ? (r.severity as Severity) : prev.severity,
          opts: this.cleanOpts(k, { ...prev.opts, ...(r.opts ?? {}) }),
        };
      }
      p.automod = next;
    }
    if ('exemptRoleIds' in body) p.exemptRoleIds = ids(body.exemptRoleIds);
    if ('exemptChannelIds' in body) p.exemptChannelIds = ids(body.exemptChannelIds, 100);
    if ('reportsEnabled' in body) p.reportsEnabled = !!body.reportsEnabled;
    if ('reportsChannelId' in body) p.reportsChannelId = idOrNull(body.reportsChannelId);
    if ('reportsPingRoleId' in body) p.reportsPingRoleId = idOrNull(body.reportsPingRoleId);
    if ('appealsEnabled' in body) p.appealsEnabled = !!body.appealsEnabled;
    if ('appealsChannelId' in body) p.appealsChannelId = idOrNull(body.appealsChannelId);
    if ('appealDelayHours' in body) p.appealDelayHours = int(body.appealDelayHours, 0, 720, 24);
    return this.mod.updateSettings(guildId, p);
  }

  private cleanOpts(k: string, o: Record<string, unknown>): Record<string, unknown> {
    switch (k) {
      case 'words':
        return { words: strs(o.words, 500, 60), wildcard: o.wildcard !== false };
      case 'links':
        return { allow: strs(o.allow, 100, 80) };
      case 'invites':
        return { allowOwn: o.allowOwn !== false };
      case 'spam':
        return { count: int(o.count, 3, 30, 6), seconds: int(o.seconds, 2, 60, 5) };
      case 'dupes':
        return { count: int(o.count, 2, 20, 3), seconds: int(o.seconds, 5, 600, 30) };
      case 'mentions':
        return { max: int(o.max, 2, 50, 6) };
      case 'caps':
        return { percent: int(o.percent, 30, 100, 70), minLength: int(o.minLength, 4, 200, 12) };
      case 'emoji':
        return { max: int(o.max, 2, 100, 12) };
      case 'newacc':
        return { days: int(o.days, 1, 90, 3), blockLinks: o.blockLinks !== false };
      default:
        return {};
    }
  }

  @Get('overview')
  async overview(@Param('guildId') guildId: string, @Req() req: Request) {
    await this.guild(guildId, req);
    const [o, openReports, openAppeals] = await Promise.all([
      this.mod.overview(guildId),
      this.reportRepo.count({ where: { guildId, status: 'open' } }),
      this.appealRepo.count({ where: { guildId, status: 'open' } }),
    ]);
    return { ...o, openReports, openAppeals };
  }

  @Get('cases')
  async cases(
    @Param('guildId') guildId: string,
    @Query('q') q: string | undefined,
    @Query('action') action: string | undefined,
    @Query('source') source: string | undefined,
    @Query('page') page: string | undefined,
    @Req() req: Request,
  ) {
    await this.guild(guildId, req);
    const take = 25;
    const skip = Math.max(0, (Number(page) || 0) * take);
    const qb = this.caseRepo.createQueryBuilder('c').where('c.guild_id = :guildId', { guildId });
    if (action && (MOD_ACTIONS as readonly string[]).includes(action)) qb.andWhere('c.action = :action', { action });
    if (source === 'auto') qb.andWhere('c.mod_id IS NULL');
    if (source === 'team') qb.andWhere('c.mod_id IS NOT NULL');
    if (q?.trim()) {
      const term = q.trim().slice(0, 60);
      if (/^#?\d{1,7}$/.test(term)) qb.andWhere('c.number = :n', { n: Number(term.replace('#', '')) });
      else if (SNOWFLAKE.test(term)) qb.andWhere('c.user_id = :u', { u: term });
      else qb.andWhere('(c.user_tag ILIKE :t OR c.mod_tag ILIKE :t OR c.reason ILIKE :t)', { t: `%${term.replace(/[%_]/g, '')}%` });
    }
    const [rows, total] = await qb.orderBy('c.number', 'DESC').skip(skip).take(take).getManyAndCount();
    return { rows, total, page: skip / take, pages: Math.ceil(total / take) };
  }

  @Patch('cases/:n')
  async editCase(@Param('guildId') guildId: string, @Param('n') n: string, @Body() body: { reason?: string }, @Req() req: Request) {
    const { guild } = await this.guild(guildId, req);
    const c = await this.mod.findCase(guildId, Number(n));
    if (!c) throw new NotFoundException('Case not found');
    if (typeof body.reason !== 'string' || !body.reason.trim()) throw new BadRequestException('reason is required');
    return this.mod.setReason(c, body.reason, guild);
  }

  @Post('cases/:n/undo')
  async undoCase(@Param('guildId') guildId: string, @Param('n') n: string, @Req() req: Request) {
    const { guild, user } = await this.guild(guildId, req);
    const c = await this.mod.findCase(guildId, Number(n));
    if (!c) throw new NotFoundException('Case not found');
    const res = await this.mod.undo(guild, c, { id: null, tag: `${this.actorTag(user)} (dashboard)` });
    if (!res.ok) throw new BadRequestException(res.error);
    return res.case;
  }

  @Delete('cases/:n')
  async deleteCase(@Param('guildId') guildId: string, @Param('n') n: string, @Req() req: Request) {
    await this.guild(guildId, req);
    const c = await this.mod.findCase(guildId, Number(n));
    if (!c) throw new NotFoundException('Case not found');
    await this.mod.deleteCase(c);
    return { ok: true };
  }

  @Get('dossier/:userId')
  async dossier(@Param('guildId') guildId: string, @Param('userId') userId: string, @Req() req: Request) {
    const { guild } = await this.guild(guildId, req);
    if (!SNOWFLAKE.test(userId)) throw new BadRequestException('Bad user id');
    const d = await this.mod.dossier(guild, userId);
    return {
      userId,
      tag: d.user?.tag ?? null,
      avatar: d.user?.displayAvatarURL({ size: 128 }) ?? null,
      createdAt: d.user ? new Date(d.user.createdTimestamp) : null,
      joinedAt: d.member?.joinedAt ?? null,
      onServer: !!d.member,
      points: d.points,
      risk: d.risk,
      next: d.next,
      ladder: d.ladder,
      cases: d.cases,
    };
  }

  @Get('reports')
  async reports(@Param('guildId') guildId: string, @Query('status') status: string | undefined, @Req() req: Request) {
    await this.guild(guildId, req);
    const where = status && ['open', 'actioned', 'dismissed'].includes(status) ? { guildId, status: status as ModReport['status'] } : { guildId };
    return this.reportRepo.find({ where, order: { createdAt: 'DESC' }, take: 50 });
  }

  @Get('appeals')
  async appeals(@Param('guildId') guildId: string, @Query('status') status: string | undefined, @Req() req: Request) {
    await this.guild(guildId, req);
    const where = status && ['open', 'accepted', 'denied'].includes(status) ? { guildId, status: status as ModAppeal['status'] } : { guildId };
    return this.appealRepo.find({ where, order: { createdAt: 'DESC' }, take: 50 });
  }
}
