import {
  BadRequestException,
  Body,
  Controller,
  Delete,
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
import type { Request } from 'express';
import { DataSource, Repository } from 'typeorm';
import { AdminGuard } from '../auth/admin.guard';
import { CustomerGuard } from '../auth/customer.guard';
import { SessionGuard } from '../auth/session.guard';
import type { SessionUser } from '../auth/session.serializer';
import { ServerTemplate } from './entities/server-template.entity';
import { UserTemplateAccess } from './entities/user-template-access.entity';

@Controller('api/my/server-templates')
@UseGuards(SessionGuard, CustomerGuard)
export class TemplateAccessController {
  constructor(
    @InjectRepository(UserTemplateAccess)
    private readonly accessRepo: Repository<UserTemplateAccess>,
    @InjectRepository(ServerTemplate)
    private readonly templateRepo: Repository<ServerTemplate>,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
  @Header('Pragma', 'no-cache')
  async myTemplates(@Req() req: Request) {
    const user = (req as Request & { user: SessionUser }).user;
    if (user.role === 'admin') {
      const list = await this.templateRepo.find({
        order: { createdAt: 'DESC' },
        select: ['id', 'name', 'description', 'discordTemplateUrl', 'iconUrl', 'createdAt'],
      });
      // Admin gets all templates without access metadata
      return list.map((t) => ({ ...t, access: null }));
    }

    const rows = await this.accessRepo.find({ where: { userId: user.id } });
    const ids = rows.map((r) => r.templateId);
    if (!ids.length) return [];
    const templates = await this.templateRepo.find({
      where: ids.map((id) => ({ id })),
      select: ['id', 'name', 'description', 'discordTemplateUrl', 'iconUrl', 'createdAt'],
      order: { createdAt: 'DESC' },
    });
    const accessByTemplate = new Map(rows.map((r) => [r.templateId, r]));
    return templates.map((t) => {
      const a = accessByTemplate.get(t.id);
      return {
        ...t,
        access: a
          ? {
              grantedAt: a.grantedAt,
              installedAt: a.installedAt,
              installedGuildId: a.installedGuildId,
              usageType: a.usageType,
              pricePaid: a.pricePaid,
              currency: a.currency,
            }
          : null,
      };
    });
  }
}

@Controller('api/admin/template-access')
@UseGuards(SessionGuard, AdminGuard)
export class TemplateAccessAdminController {
  constructor(
    @InjectRepository(UserTemplateAccess)
    private readonly accessRepo: Repository<UserTemplateAccess>,
    @InjectRepository(ServerTemplate)
    private readonly templateRepo: Repository<ServerTemplate>,
    private readonly dataSource: DataSource,
    @Inject(Client) private readonly client: Client,
  ) {}

  /**
   * Candidates for the user picker. Typing a raw Discord ID is error-prone and
   * unverifiable, so the list is built from people we already know:
   * existing grant holders, buyers, and owners of servers the bot is on.
   * A pasted ID still resolves — it is fetched from Discord and shown with a tag.
   */
  @Get('users')
  @Header('Cache-Control', 'no-store')
  async users(@Query('q') q?: string) {
    const query = q?.trim().toLowerCase() ?? '';
    const found = new Map<string, { userId: string; tag: string | null; avatarUrl: string | null; source: string }>();

    const add = (userId: string, source: string) => {
      if (!userId || found.has(userId)) return;
      const cached = this.client.users.cache.get(userId);
      found.set(userId, {
        userId,
        tag: cached?.tag ?? null,
        avatarUrl: cached?.displayAvatarURL({ size: 32 }) ?? null,
        source,
      });
    };

    const [grants, buyers] = await Promise.all([
      this.accessRepo.find({ select: ['userId'], take: 500 }),
      this.dataSource.query<{ user_id: string }[]>(
        `SELECT DISTINCT user_id FROM purchases WHERE status = 'paid' LIMIT 500`,
      ),
    ]);
    for (const row of buyers) add(row.user_id, 'buyer');
    for (const row of grants) add(row.userId, 'granted');
    for (const guild of this.client.guilds.cache.values()) add(guild.ownerId, 'server owner');

    // An exact id that is not in any of those lists is still valid — resolve it.
    if (/^\d{5,32}$/.test(query) && !found.has(query)) {
      const user = await this.client.users.fetch(query).catch(() => null);
      if (user) {
        found.set(query, {
          userId: query,
          tag: user.tag,
          avatarUrl: user.displayAvatarURL({ size: 32 }),
          source: 'discord',
        });
      }
    }

    const list = [...found.values()].filter((u) => {
      if (!query) return true;
      return `${u.userId} ${u.tag ?? ''}`.toLowerCase().includes(query);
    });

    // Buyers and existing grantees first — that is who this screen is about.
    const weight = (s: string) => (s === 'granted' ? 0 : s === 'buyer' ? 1 : s === 'discord' ? 2 : 3);
    return list.sort((a, b) => weight(a.source) - weight(b.source)).slice(0, 50);
  }

  /** Current grants, with names resolved — so revoking doesn't need an id. */
  @Get()
  @Header('Cache-Control', 'no-store')
  async list() {
    const [rows, templates] = await Promise.all([
      this.accessRepo.find({ order: { grantedAt: 'DESC' }, take: 200 }),
      this.templateRepo.find({ select: ['id', 'name'] }),
    ]);
    const nameById = new Map(templates.map((t) => [t.id, t.name]));
    // Installs through "My purchases" are recorded on the purchase, not on the access row.
    const deployed = await this.dataSource.query<{ user_id: string; template_id: string; guild_id: string }[]>(
      `SELECT DISTINCT ON (user_id, template_id) user_id, template_id, deployed_guild_id AS guild_id
       FROM purchases WHERE deployed_guild_id IS NOT NULL ORDER BY user_id, template_id, deployed_at DESC NULLS LAST`,
    );
    const guildByPair = new Map(deployed.map((d) => [`${d.user_id}:${d.template_id}`, d.guild_id]));
    return rows.map((r) => ({
      userId: r.userId,
      userTag: this.client.users.cache.get(r.userId)?.tag ?? null,
      templateId: r.templateId,
      templateName: nameById.get(r.templateId) ?? 'Removed template',
      grantedAt: r.grantedAt,
      installedGuildId: r.installedGuildId ?? guildByPair.get(`${r.userId}:${r.templateId}`) ?? null,
    }));
  }

  @Post()
  async grant(@Body() body: { userId: string; templateId: string }) {
    const userId = body?.userId?.trim();
    const templateId = body?.templateId?.trim();
    if (!userId || !templateId) throw new BadRequestException('userId and templateId required');
    const existing = await this.accessRepo.findOne({ where: { userId, templateId } });
    const row = existing ?? (await this.accessRepo.save(this.accessRepo.create({ userId, templateId })));
    await this.ensureManualPurchase(userId, templateId);
    return row;
  }

  /**
   * Orders delivered by hand (Etsy, gifts): give the buyer a zero-price purchase,
   * so the server shows up in "My purchases" and installs exactly like a shop
   * order (install page, #start-here, 30-day Premium gift). Granting again only
   * adds another one when every earlier purchase has already been installed.
   */
  private async ensureManualPurchase(userId: string, templateId: string): Promise<void> {
    await this.dataSource.query(
      `INSERT INTO purchases (user_id, template_id, provider, amount, currency, status, product_id, template_version_id)
       SELECT $1::varchar, $2::uuid, 'manual', 0, 'USD', 'paid',
              (SELECT id FROM store_templates WHERE template_id = $2::uuid LIMIT 1),
              (SELECT id FROM template_versions WHERE template_id = $2::uuid ORDER BY version DESC LIMIT 1)
       WHERE NOT EXISTS (
         SELECT 1 FROM purchases
         WHERE user_id = $1::varchar AND template_id = $2::uuid AND status = 'paid' AND deployed_guild_id IS NULL
       )`,
      [userId, templateId],
    );
  }

  @Delete(':userId/:templateId')
  async revoke(@Param('userId') userId: string, @Param('templateId') templateId: string) {
    await this.accessRepo.delete({ userId, templateId });
    // Close only a hand-given purchase that was never installed; paid orders are never touched here.
    await this.dataSource.query(
      `UPDATE purchases SET status = 'refunded'
       WHERE user_id = $1 AND template_id = $2 AND provider = 'manual' AND status = 'paid' AND deployed_guild_id IS NULL`,
      [userId, templateId],
    );
    return { ok: true };
  }
}

