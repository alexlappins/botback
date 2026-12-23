import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { ChannelType, Client, type Guild } from 'discord.js';


import { CustomerGuard } from '../auth/customer.guard';
import { SessionGuard } from '../auth/session.guard';
import type { SessionUser } from '../auth/session.serializer';
import { GuildsService } from '../dashboard/guilds.service';
import { limitsFor, premiumRequired } from '../premium/plan-limits';
import { PremiumService } from '../premium/premium.service';
import type { TicketCategory, TicketSettings } from './entities/ticket.entities';
import { TICKET_PRESETS, type PresetKey } from './tickets.presets';
import { TicketsService } from './tickets.service';

const SNOWFLAKE = /^\d{17,20}$/;
const idOrNull = (v: unknown) => (typeof v === 'string' && SNOWFLAKE.test(v) ? v : null);
const ids = (v: unknown, max = 25) => (Array.isArray(v) ? [...new Set(v.map(String).filter((x) => SNOWFLAKE.test(x)))].slice(0, max) : []);
const int = (v: unknown, min: number, max: number, d: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
};
const str = (v: unknown, max: number, d = '') => (typeof v === 'string' ? v.slice(0, max) : d);
const hhmm = (v: unknown, d: string) => (typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : d);
const validTz = (v: unknown) => {
  if (typeof v !== 'string' || !v) return 'UTC';
  try {
    new Intl.DateTimeFormat('en', { timeZone: v });
    return v;
  } catch {
    return 'UTC';
  }
};

/** Dashboard API for the Tickets page. */
@Controller('api/guilds/:guildId/tickets')
@UseGuards(SessionGuard, CustomerGuard)
export class TicketsController {
  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly tickets: TicketsService,
    private readonly guilds: GuildsService,
    private readonly premium: PremiumService,
  ) {}

  private async guild(guildId: string, req: Request): Promise<Guild> {
    const user = (req as Request & { user: SessionUser }).user;
    const list = await this.guilds.getUserGuilds(user.accessToken, user.refreshToken);
    if (!list.some((g) => g.id === guildId)) throw new UnauthorizedException('No access to this guild');
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) throw new NotFoundException('The bot is not on this server');
    return guild;
  }

  @Get('settings')
  async get(@Param('guildId') guildId: string, @Req() req: Request) {
    await this.guild(guildId, req);
    const premium = await this.premium.isPremium(guildId);
    const lim = limitsFor(premium);
    return {
      settings: await this.tickets.getSettings(guildId),
      categories: await this.tickets.categories(guildId),
      presets: Object.keys(TICKET_PRESETS),
      premium,
      limits: { topics: lim.ticketTopics, questions: lim.ticketQuestions },
    };
  }

  @Put('settings')
  async put(@Param('guildId') guildId: string, @Body() b: Record<string, unknown>, @Req() req: Request) {
    await this.guild(guildId, req);
    const p: Partial<TicketSettings> = {};
    if ('enabled' in b) p.enabled = !!b.enabled;
    if ('logChannelId' in b) p.logChannelId = idOrNull(b.logChannelId);
    if ('panelTitle' in b) p.panelTitle = str(b.panelTitle, 200, '🎫 Need help?') || '🎫 Need help?';
    if ('panelText' in b) p.panelText = str(b.panelText, 1500) || '\u200b';
    if ('panelColor' in b) p.panelColor = /^#[0-9a-f]{6}$/i.test(String(b.panelColor)) ? String(b.panelColor) : '#b4a6ff';
    if ('panelStyle' in b) p.panelStyle = b.panelStyle === 'menu' ? 'menu' : 'buttons';
    if ('maxOpen' in b) p.maxOpen = int(b.maxOpen, 1, 10, 2);
    if ('cooldownMin' in b) p.cooldownMin = int(b.cooldownMin, 0, 1440, 5);
    if ('blockedRoleId' in b) p.blockedRoleId = idOrNull(b.blockedRoleId);
    if ('autoClose' in b) p.autoClose = !!b.autoClose;
    if ('warnHours' in b) p.warnHours = int(b.warnHours, 1, 336, 24);
    if ('closeHours' in b) p.closeHours = int(b.closeHours, 2, 720, 48);
    if ('nudge' in b) p.nudge = !!b.nudge;
    if ('nudgeMin' in b) p.nudgeMin = int(b.nudgeMin, 5, 1440, 30);
    if ('nudgeRoleId' in b) p.nudgeRoleId = idOrNull(b.nudgeRoleId);
    if ('hoursOn' in b) p.hoursOn = !!b.hoursOn;
    if ('hoursFrom' in b) p.hoursFrom = hhmm(b.hoursFrom, '10:00');
    if ('hoursTo' in b) p.hoursTo = hhmm(b.hoursTo, '22:00');
    if ('hoursTz' in b) p.hoursTz = validTz(b.hoursTz);
    if ('priorityRoleIds' in b) p.priorityRoleIds = ids(b.priorityRoleIds);
    if ('snippets' in b && Array.isArray(b.snippets)) {
      const seen = new Set<string>();
      p.snippets = (b.snippets as Record<string, unknown>[])
        .map((x) => ({ name: str(x?.name, 40).trim().toLowerCase().replace(/\s+/g, '-'), text: str(x?.text, 1800).trim() }))
        .filter((x) => x.name && x.text && !seen.has(x.name) && seen.add(x.name))
        .slice(0, 25);
    }
    if ('dmTranscript' in b) p.dmTranscript = !!b.dmTranscript;
    if ('rating' in b) p.rating = !!b.rating;
    if ('claimLock' in b) p.claimLock = !!b.claimLock;
    if ('memberCard' in b) p.memberCard = !!b.memberCard;
    if ('deleteAfterHours' in b) p.deleteAfterHours = int(b.deleteAfterHours, 0, 720, 24);
    const s = await this.tickets.updateSettings(guildId, p);
    if (s.hoursOn && s.hoursFrom === s.hoursTo) throw new BadRequestException('Working hours start and end are the same.');
    if (s.autoClose && s.warnHours >= s.closeHours) await this.tickets.updateSettings(guildId, { warnHours: Math.max(1, s.closeHours - 1) });
    return this.tickets.getSettings(guildId);
  }

  /** Replace the whole category list (order = position). Missing ids are deleted. */
  @Put('categories')
  async putCategories(@Param('guildId') guildId: string, @Body() body: { categories?: unknown[] }, @Req() req: Request) {
    const guild = await this.guild(guildId, req);
    if (!Array.isArray(body.categories)) throw new BadRequestException('categories must be a list');
    if (body.categories.length > 25) throw new BadRequestException('At most 25 categories (Discord limit for a panel).');
    const existing = await this.tickets.categories(guildId);
    // Free plan: 3 topics, 3 form questions, no applications. What a server
    // already saved above that is kept, never cut (Free/Premium split 22.12.2026).
    const premium = await this.premium.isPremium(guildId);
    const lim = limitsFor(premium);
    if (body.categories.length > Math.max(lim.ticketTopics, premium ? 0 : existing.length)) {
      throw new BadRequestException(
        premium
          ? `At most ${lim.ticketTopics} topics.`
          : premiumRequired(`The free plan includes ${lim.ticketTopics} ticket topics. Premium allows up to ${limitsFor(true).ticketTopics}.`, { limit: lim.ticketTopics }),
      );
    }
    const keep = new Set<string>();
    const rows: Partial<TicketCategory>[] = body.categories.map((raw, position) => {
      const c = raw as Record<string, unknown>;
      const id = typeof c.id === 'string' && existing.some((e) => e.id === c.id) ? c.id : undefined;
      if (id) keep.add(id);
      const name = str(c.name, 80).trim();
      if (!name) throw new BadRequestException(`Category ${position + 1} needs a name.`);
      const mode = c.mode === 'thread' ? 'thread' : 'channel';
      const threadChannelId = idOrNull(c.threadChannelId);
      if (mode === 'thread' && threadChannelId && guild.channels.cache.get(threadChannelId)?.type !== ChannelType.GuildText) {
        throw new BadRequestException(`"${name}": threads need a text channel.`);
      }
      return {
        ...(id ? { id } : {}),
        guildId,
        position,
        emoji: str(c.emoji, 64, '🎫').trim() || '🎫',
        name,
        description: str(c.description, 100),
        staffRoleIds: ids(c.staffRoleIds),
        mode,
        parentId: idOrNull(c.parentId),
        threadChannelId,
        naming: str(c.naming, 60, 'ticket-{number}').trim() || 'ticket-{number}',
        welcome: str(c.welcome, 1500),
        questions: Array.isArray(c.questions)
          ? c.questions
              .map((q) => str(q, 45).trim())
              .filter(Boolean)
              .slice(0, Math.max(lim.ticketQuestions, premium ? 0 : (existing.find((e) => e.id === id)?.questions.length ?? 0)))
          : [],
        isApplication: premium ? !!c.isApplication : !!(c.isApplication && existing.find((e) => e.id === id)?.isApplication),
        approveRoleId: idOrNull(c.approveRoleId),
      };
    });
    const remove = existing.filter((e) => !keep.has(e.id)).map((e) => e.id);
    if (remove.length) await this.tickets.catRepo.delete(remove);
    await this.tickets.catRepo.save(rows.map((r) => this.tickets.catRepo.create(r)));
    return this.tickets.categories(guildId);
  }

  @Post('presets/:key')
  async preset(@Param('guildId') guildId: string, @Param('key') key: string, @Req() req: Request) {
    await this.guild(guildId, req);
    if (!(key in TICKET_PRESETS)) throw new BadRequestException('Unknown preset');
    return this.tickets.applyPreset(guildId, key as PresetKey);
  }

  @Post('panel')
  async panel(@Param('guildId') guildId: string, @Body() body: { channelId?: string }, @Req() req: Request) {
    const guild = await this.guild(guildId, req);
    const s = await this.tickets.getSettings(guildId);
    if (!s.enabled) throw new BadRequestException('Turn tickets on and save first.');
    const ch = idOrNull(body.channelId);
    if (!ch) throw new BadRequestException('Pick a channel for the panel.');
    const r = await this.tickets.publishPanel(guild, ch);
    if (!r.ok) throw new BadRequestException(r.error);
    return this.tickets.getSettings(guildId);
  }

  @Get('overview')
  async overview(@Param('guildId') guildId: string, @Req() req: Request) {
    await this.guild(guildId, req);
    return this.tickets.overview(guildId);
  }

  @Get('list')
  async list(
    @Param('guildId') guildId: string,
    @Query('status') status: string | undefined,
    @Query('category') category: string | undefined,
    @Query('q') q: string | undefined,
    @Query('page') page: string | undefined,
    @Req() req: Request,
  ) {
    await this.guild(guildId, req);
    const take = 25;
    const skip = Math.max(0, (Number(page) || 0) * take);
    const qb = this.tickets.ticketRepo.createQueryBuilder('t').where('t.guild_id = :guildId', { guildId });
    if (status === 'closed') qb.andWhere("t.status = 'closed'");
    else if (status === 'open') qb.andWhere("t.status <> 'closed'");
    if (category && /^[0-9a-f-]{36}$/.test(category)) qb.andWhere('t.category_id = :category', { category });
    if (q?.trim()) {
      const term = q.trim().slice(0, 80);
      if (/^#?\d{1,7}$/.test(term)) qb.andWhere('t.number = :n', { n: Number(term.replace('#', '')) });
      else {
        const like = `%${term.replace(/[%_]/g, '')}%`;
        qb.andWhere(
          '(t.user_tag ILIKE :like OR t.claimed_tag ILIKE :like OR t.close_reason ILIKE :like OR EXISTS (SELECT 1 FROM ticket_messages m WHERE m.ticket_id = t.id::text AND m.content ILIKE :like))',
          { like },
        );
      }
    }
    const [rows, total] = await qb.orderBy('t.number', 'DESC').skip(skip).take(take).getManyAndCount();
    return { rows, total, page: skip / take, pages: Math.ceil(total / take) };
  }

  @Get('list/:id/transcript')
  async transcript(@Param('guildId') guildId: string, @Param('id') id: string, @Req() req: Request) {
    await this.guild(guildId, req);
    const t = await this.tickets.ticketRepo.findOne({ where: { id, guildId } });
    if (!t) throw new NotFoundException('Ticket not found');
    return { ticket: t, messages: await this.tickets.msgRepo.find({ where: { ticketId: t.id }, order: { createdAt: 'ASC' }, take: 2000 }) };
  }
}

/** Transcript page (lvl-up.bot/t/:token): the ticket owner, server admins and the topic's staff. */
@Controller('api/tickets/transcript')
@UseGuards(SessionGuard)
export class TicketTranscriptController {
  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly tickets: TicketsService,
    private readonly guilds: GuildsService,
  ) {}

  @Get(':token')
  async get(@Param('token') token: string, @Req() req: Request) {
    if (!/^[\w-]{10,40}$/.test(token)) throw new NotFoundException();
    const t = await this.tickets.ticketRepo.findOne({ where: { transcriptToken: token, status: 'closed' } });
    if (!t) throw new NotFoundException('Transcript not found');
    const user = (req as Request & { user: SessionUser }).user;
    let allowed = user.id === t.userId;
    if (!allowed) {
      const guild = this.client.guilds.cache.get(t.guildId);
      const member = guild ? await guild.members.fetch(user.id).catch(() => null) : null;
      if (member) allowed = await this.tickets.isStaff(member, t.categoryId);
      if (!allowed) {
        const list = await this.guilds.getUserGuilds(user.accessToken, user.refreshToken).catch(() => []);
        allowed = list.some((g) => g.id === t.guildId);
      }
    }
    if (!allowed) throw new ForbiddenException('Only the ticket owner and the server team can open this transcript.');
    const guild = this.client.guilds.cache.get(t.guildId);
    const messages = await this.tickets.msgRepo.find({ where: { ticketId: t.id }, order: { createdAt: 'ASC' }, take: 2000 });
    return {
      server: { name: guild?.name ?? 'Discord server', icon: guild?.iconURL({ size: 128 }) ?? null },
      ticket: {
        number: t.number,
        category: `${t.categoryEmoji} ${t.categoryName}`,
        userTag: t.userTag,
        claimedTag: t.claimedTag,
        createdAt: t.createdAt,
        closedAt: t.closedAt,
        closedBy: t.closedBy,
        closeReason: t.closeReason,
        rating: t.rating,
        answers: t.answers,
      },
      messages: messages.map((m) => ({
        authorName: m.authorName,
        authorAvatar: m.authorAvatar,
        isBot: m.isBot,
        isStaff: m.isStaff,
        content: m.content,
        embeds: m.embeds,
        attachments: m.attachments,
        createdAt: m.createdAt,
      })),
    };
  }
}

