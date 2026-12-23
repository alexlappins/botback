import { BadRequestException, Body, Controller, Delete, Get, Inject, NotFoundException, Param, Patch, Post, Put, Query, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Request } from 'express';
import { Client, type Guild } from 'discord.js';
import { In, MoreThan, Repository } from 'typeorm';

import { CustomerGuard } from '../auth/customer.guard';
import { SessionGuard } from '../auth/session.guard';
import type { SessionUser } from '../auth/session.serializer';
import { GuildsService } from '../dashboard/guilds.service';
import { Goal } from '../goals/entities/goal.entity';
import { DEFAULT_REQ, type Giveaway, type GiveawayDraft, type GiveawaySettings, type StartMode, type TemplateTrigger } from './entities/giveaway.entities';
import { GiveawaysService } from './giveaways.service';
import { limitsFor, premiumRequired } from '../premium/plan-limits';
import { PremiumService } from '../premium/premium.service';

const SNOWFLAKE = /^\d{17,20}$/;
const idOrNull = (v: unknown) => (typeof v === 'string' && SNOWFLAKE.test(v) ? v : null);
const int = (v: unknown, min: number, max: number, d: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
};
const str = (v: unknown, max: number, d = '') => (typeof v === 'string' ? v.slice(0, max) : d);
const color = (v: unknown, d: string) => (/^#[0-9a-f]{6}$/i.test(String(v)) ? String(v) : d);

/** Cleans a draft coming from the dashboard. */
export function cleanDraft(b: Record<string, unknown>, defColor: string): GiveawayDraft {
  const r = (b.req ?? {}) as Record<string, unknown>;
  const prize = str(b.prize, 200).trim();
  if (!prize) throw new BadRequestException('The giveaway needs a prize.');
  const img = str(b.imageUrl, 500).trim();
  return {
    prize,
    description: str(b.description, 1000),
    imageUrl: /^https:\/\//.test(img) || img.startsWith('/api/uploads/') ? img : null,
    color: color(b.color, defColor),
    winnerCount: int(b.winnerCount, 1, 20, 1),
    durationMin: int(b.durationMin, 5, 60 * 1440, 1440),
    channelId: idOrNull(b.channelId),
    pingRoleId: idOrNull(b.pingRoleId),
    req: {
      ...DEFAULT_REQ,
      roleId: idOrNull(r.roleId),
      level: int(r.level, 0, 500, 0),
      msgs7: int(r.msgs7, 0, 10_000, 0),
      watchMin: int(r.watchMin, 0, 100_000, 0),
      accountDays: int(r.accountDays, 0, 3650, 0),
      joinedBefore: !!r.joinedBefore,
      clean: !!r.clean,
      linked: !!r.linked,
    },
    bonus: Array.isArray(b.bonus)
      ? (b.bonus as Record<string, unknown>[])
          .map((x) => ({ roleId: idOrNull(x?.roleId) ?? '', entries: int(x?.entries, 1, 10, 1) }))
          .filter((x) => x.roleId)
          .slice(0, 10)
      : [],
    levelBonus: !!b.levelBonus,
    claim: !!b.claim,
    claimHours: int(b.claimHours, 1, 168, 24),
    codes: Array.isArray(b.codes)
      ? [...new Set((b.codes as unknown[]).map((c) => String(c).trim().slice(0, 200)).filter(Boolean))].slice(0, 200)
      : typeof b.codes === 'string'
        ? [...new Set(b.codes.split('\n').map((c) => c.trim().slice(0, 200)).filter(Boolean))].slice(0, 200)
        : [],
    endWithStream: !!b.endWithStream,
  };
}

/** What the dashboard may see: no codes, only how many are left. */
function view(g: Giveaway, entrants?: number) {
  const { codes, ...rest } = g;
  const given = g.winners.filter((w) => w.code).length;
  return { ...rest, codesTotal: codes.length, codesLeft: Math.max(0, codes.length - given), winners: g.winners.map(({ code, ...w }) => ({ ...w, hasCode: !!code })), entrants };
}

@Controller('api/guilds/:guildId/giveaways')
@UseGuards(SessionGuard, CustomerGuard)
export class GiveawaysController {
  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly gw: GiveawaysService,
    private readonly guilds: GuildsService,
    @InjectRepository(Goal) private readonly goalRepo: Repository<Goal>,
    private readonly premium: PremiumService,
  ) {}

  private async guild(guildId: string, req: Request): Promise<{ guild: Guild; user: SessionUser }> {
    const user = (req as Request & { user: SessionUser }).user;
    const list = await this.guilds.getUserGuilds(user.accessToken, user.refreshToken);
    if (!list.some((g) => g.id === guildId)) throw new UnauthorizedException('No access to this guild');
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) throw new NotFoundException('The bot is not on this server');
    return { guild, user };
  }
  private host(u: SessionUser) {
    return { id: SNOWFLAKE.test(u.id) ? u.id : null, tag: (u.username || 'Dashboard').slice(0, 60) };
  }
  private async one(guildId: string, id: string) {
    const g = await this.gw.gwRepo.findOne({ where: { id, guildId } });
    if (!g) throw new NotFoundException('Giveaway not found');
    return g;
  }

  @Get('settings')
  async getSettings(@Param('guildId') guildId: string, @Req() req: Request) {
    await this.guild(guildId, req);
    const goals = await this.goalRepo
      .createQueryBuilder('g')
      .select('DISTINCT g.name', 'name')
      .where('g.guild_id = :guildId', { guildId })
      .getRawMany<{ name: string }>()
      .catch(() => []);
    const premium = await this.premium.isPremium(guildId);
    return { settings: await this.gw.getSettings(guildId), goals: goals.map((g) => g.name), premium, limits: { active: limitsFor(premium).giveawaysActive } };
  }

  @Put('settings')
  async putSettings(@Param('guildId') guildId: string, @Body() b: Record<string, unknown>, @Req() req: Request) {
    await this.guild(guildId, req);
    const p: Partial<GiveawaySettings> = {};
    if ('enabled' in b) p.enabled = !!b.enabled;
    if ('logChannelId' in b) p.logChannelId = idOrNull(b.logChannelId);
    if ('managerRoleIds' in b) p.managerRoleIds = Array.isArray(b.managerRoleIds) ? [...new Set(b.managerRoleIds.map(String).filter((x) => SNOWFLAKE.test(x)))].slice(0, 25) : [];
    if ('blacklistRoleId' in b) p.blacklistRoleId = idOrNull(b.blacklistRoleId);
    if ('dmEnabled' in b) p.dmEnabled = !!b.dmEnabled;
    if ('dmTemplate' in b) p.dmTemplate = str(b.dmTemplate, 1500).trim() || null;
    if ('winnerCard' in b) p.winnerCard = !!b.winnerCard;
    if ('defaultColor' in b) p.defaultColor = color(b.defaultColor, '#ffda78');
    return this.gw.updateSettings(guildId, p);
  }

  @Get('overview')
  async overview(@Param('guildId') guildId: string, @Req() req: Request) {
    await this.guild(guildId, req);
    const since = new Date(Date.now() - 30 * 86_400_000);
    const [running, recent] = await Promise.all([
      this.gw.gwRepo.find({ where: { guildId, status: In(['live', 'scheduled']) }, order: { number: 'DESC' }, take: 30 }),
      this.gw.gwRepo.find({ where: { guildId, status: 'ended', endedAt: MoreThan(since) }, order: { number: 'DESC' }, take: 100 }),
    ]);
    const counts = new Map<string, number>();
    const ids = [...running, ...recent].map((g) => g.id);
    if (ids.length) {
      const rows = await this.gw.entryRepo
        .createQueryBuilder('e')
        .select('e.giveaway_id', 'id')
        .addSelect('COUNT(*)::int', 'n')
        .where('e.giveaway_id IN (:...ids)', { ids })
        .groupBy('e.giveaway_id')
        .getRawMany<{ id: string; n: number }>();
      for (const r of rows) counts.set(r.id, Number(r.n));
    }
    const winners = recent.flatMap((g) => g.winners.filter((w) => !w.replaced));
    const claimable = recent.filter((g) => g.claim).flatMap((g) => g.winners.filter((w) => !w.replaced));
    return {
      running: running.map((g) => view(g, counts.get(g.id) ?? 0)),
      recent: recent.slice(0, 10).map((g) => view(g, counts.get(g.id) ?? 0)),
      stats: {
        live: running.filter((g) => g.status === 'live').length,
        scheduled: running.filter((g) => g.status === 'scheduled').length,
        entrantsNow: running.filter((g) => g.status === 'live').reduce((s, g) => s + (counts.get(g.id) ?? 0), 0),
        last30: recent.length,
        fromStreams: recent.filter((g) => g.startMode === 'now' && g.streamSubId).length,
        winners: winners.length,
        claimedPct: claimable.length ? Math.round((claimable.filter((w) => w.claimed).length / claimable.length) * 100) : null,
      },
    };
  }

  @Get('list')
  async list(@Param('guildId') guildId: string, @Query('q') q: string | undefined, @Query('page') page: string | undefined, @Req() req: Request) {
    await this.guild(guildId, req);
    const take = 25;
    const skip = Math.max(0, (Number(page) || 0) * take);
    const qb = this.gw.gwRepo.createQueryBuilder('g').where("g.guild_id = :guildId AND g.status IN ('ended','cancelled')", { guildId });
    if (q?.trim()) {
      const like = `%${q.trim().slice(0, 60).replace(/[%_]/g, '')}%`;
      qb.andWhere("(g.prize ILIKE :like OR g.winners::text ILIKE :like)", { like });
    }
    const [rows, total] = await qb.orderBy('g.number', 'DESC').skip(skip).take(take).getManyAndCount();
    return { rows: rows.map((g) => view(g)), total, page: skip / take, pages: Math.ceil(total / take) };
  }

  @Post()
  async create(@Param('guildId') guildId: string, @Body() b: Record<string, unknown>, @Req() req: Request) {
    const { guild, user } = await this.guild(guildId, req);
    const s = await this.gw.getSettings(guildId);
    const draft = cleanDraft((b.draft ?? {}) as Record<string, unknown>, s.defaultColor);
    const mode: StartMode = b.mode === 'schedule' ? 'schedule' : 'now';
    const startsAt = typeof b.startsAt === 'string' && !Number.isNaN(Date.parse(b.startsAt)) ? new Date(b.startsAt) : null;
    const r = await this.gw.create(guild, draft, this.host(user), mode, { startsAt });
    if (!r.ok) throw new BadRequestException(r.error);
    return view(r.giveaway, 0);
  }

  @Patch(':id')
  async edit(@Param('guildId') guildId: string, @Param('id') id: string, @Body() b: Record<string, unknown>, @Req() req: Request) {
    await this.guild(guildId, req);
    const g = await this.one(guildId, id);
    if (g.status !== 'live' && g.status !== 'scheduled') throw new BadRequestException('Only running or scheduled giveaways can be changed.');
    const p: Partial<Giveaway> = {};
    if ('prize' in b) p.prize = str(b.prize, 200).trim() || g.prize;
    if ('description' in b) p.description = str(b.description, 1000);
    if ('winnerCount' in b) p.winnerCount = int(b.winnerCount, 1, 20, g.winnerCount);
    if ('endsAt' in b && typeof b.endsAt === 'string' && g.status === 'live') {
      const t = Date.parse(b.endsAt);
      if (Number.isNaN(t) || t < Date.now() + 60_000) throw new BadRequestException('The new end must be at least a minute from now.');
      p.endsAt = new Date(t);
    }
    if ('startsAt' in b && typeof b.startsAt === 'string' && g.status === 'scheduled') {
      const t = Date.parse(b.startsAt);
      if (Number.isNaN(t) || t < Date.now()) throw new BadRequestException('Pick a start time in the future.');
      p.startsAt = new Date(t);
    }
    await this.gw.gwRepo.update({ id }, p);
    await this.gw.refreshMessage(id);
    return view(await this.one(guildId, id));
  }

  @Post(':id/end')
  async end(@Param('guildId') guildId: string, @Param('id') id: string, @Req() req: Request) {
    const { guild } = await this.guild(guildId, req);
    const g = await this.one(guildId, id);
    if (g.status === 'scheduled') {
      const r = await this.gw.start(guild, g);
      if (!r.ok) throw new BadRequestException(r.error);
      return view(r.giveaway, 0);
    }
    const r = await this.gw.end(guild, g);
    if (!r.ok) throw new BadRequestException(r.error);
    return view(r.giveaway);
  }

  @Post(':id/reroll')
  async reroll(@Param('guildId') guildId: string, @Param('id') id: string, @Body() b: { userId?: string }, @Req() req: Request) {
    const { guild } = await this.guild(guildId, req);
    const r = await this.gw.reroll(guild, await this.one(guildId, id), idOrNull(b?.userId));
    if (!r.ok) throw new BadRequestException(r.error);
    return view(r.giveaway);
  }

  @Post(':id/cancel')
  async cancel(@Param('guildId') guildId: string, @Param('id') id: string, @Req() req: Request) {
    const { guild } = await this.guild(guildId, req);
    const r = await this.gw.cancel(guild, await this.one(guildId, id));
    if (!r.ok) throw new BadRequestException(r.error);
    return view(r.giveaway);
  }

  @Get(':id/entries')
  async entries(@Param('guildId') guildId: string, @Param('id') id: string, @Req() req: Request) {
    await this.guild(guildId, req);
    const g = await this.one(guildId, id);
    const rows = await this.gw.entryRepo.find({ where: { giveawayId: g.id }, order: { tickets: 'DESC', createdAt: 'ASC' }, take: 500 });
    return { total: await this.gw.entryRepo.count({ where: { giveawayId: g.id } }), rows: rows.map((r) => ({ userId: r.userId, userTag: r.userTag, tickets: r.tickets, at: r.createdAt })) };
  }

  // ── templates ────────────────────────────────────────────

  @Get('templates/all')
  async templates(@Param('guildId') guildId: string, @Req() req: Request) {
    await this.guild(guildId, req);
    const list = await this.gw.tplRepo.find({ where: { guildId }, order: { updatedAt: 'DESC' } });
    return list.map((t) => ({ ...t, draft: { ...t.draft, codes: [], codesTotal: t.draft.codes.length } }));
  }

  @Put('templates/:tid')
  async saveTemplate(@Param('guildId') guildId: string, @Param('tid') tid: string, @Body() b: Record<string, unknown>, @Req() req: Request) {
    await this.guild(guildId, req);
    const s = await this.gw.getSettings(guildId);
    const existing = tid !== 'new' ? await this.gw.tplRepo.findOne({ where: { id: tid, guildId } }) : null;
    if (tid !== 'new' && !existing) throw new NotFoundException('Template not found');
    const draftIn = (b.draft ?? {}) as Record<string, unknown>;
    // Codes are write-only: an empty list from the browser keeps the saved ones.
    const keepCodes = existing && (!draftIn.codes || (Array.isArray(draftIn.codes) && !draftIn.codes.length) || draftIn.codes === '');
    const draft = cleanDraft(draftIn, s.defaultColor);
    if (keepCodes) draft.codes = existing!.draft.codes;
    const trigger: TemplateTrigger = (['manual', 'weekly', 'stream', 'goal'] as const).includes(b.trigger as TemplateTrigger) ? (b.trigger as TemplateTrigger) : 'manual';
    if (trigger === 'goal' && !str(b.goalName, 60).trim()) throw new BadRequestException('Pick the goal.');
    if (trigger !== 'manual' && b.active !== false && !(await this.premium.isPremium(guildId))) {
      throw new BadRequestException(premiumRequired('Automatic giveaways (every stream, weekly, when a goal is reached) are part of Premium.'));
    }
    const row = this.gw.tplRepo.create({
      ...(existing ?? {}),
      guildId,
      name: str(b.name, 80).trim() || draft.prize.slice(0, 80),
      draft,
      trigger,
      weekday: int(b.weekday, 0, 6, 0),
      time: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(b.time)) ? String(b.time) : '18:00',
      tz: (() => {
        try {
          new Intl.DateTimeFormat('en', { timeZone: String(b.tz) });
          return String(b.tz);
        } catch {
          return 'UTC';
        }
      })(),
      goalName: trigger === 'goal' ? str(b.goalName, 60).trim() : null,
      active: b.active !== false,
      // A new goal template must not fire for goals reached before it existed.
      lastRunAt: existing?.lastRunAt ?? new Date(),
    });
    const saved = await this.gw.tplRepo.save(row);
    return { ...saved, draft: { ...saved.draft, codes: [], codesTotal: saved.draft.codes.length } };
  }

  @Delete('templates/:tid')
  async deleteTemplate(@Param('guildId') guildId: string, @Param('tid') tid: string, @Req() req: Request) {
    await this.guild(guildId, req);
    await this.gw.tplRepo.delete({ id: tid, guildId });
    return { ok: true };
  }

  @Post('templates/:tid/run')
  async runTemplate(@Param('guildId') guildId: string, @Param('tid') tid: string, @Req() req: Request) {
    const { guild, user } = await this.guild(guildId, req);
    const t = await this.gw.tplRepo.findOne({ where: { id: tid, guildId } });
    if (!t) throw new NotFoundException('Template not found');
    const r = await this.gw.create(guild, t.draft, this.host(user), 'now', { templateId: t.id });
    if (!r.ok) throw new BadRequestException(r.error);
    return view(r.giveaway, 0);
  }
}
