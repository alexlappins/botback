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
  UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Client } from 'discord.js';
import { Repository } from 'typeorm';

import { SessionGuard } from '../auth/session.guard';
import { ServerTemplate } from '../server-templates/entities/server-template.entity';
import { TemplateChannel } from '../server-templates/entities/template-channel.entity';
import { TemplateCategory } from '../server-templates/entities/template-category.entity';
import { TemplateVersion } from '../server-templates/entities/template-version.entity';
import { TemplateInstallService } from '../server-templates/template-install.service';
import { TemplateValidationService } from '../server-templates/template-validation.service';
import { TemplateVersionsService } from '../server-templates/template-versions.service';
import { StoreTemplate } from '../store/entities/store-template.entity';
import { AdminAuditService } from './admin-audit.service';
import { DevGuard, RequireCapability, type DevRequest } from './dev.guard';

/** ТЗ этап 4: конструктор шаблонов — список, версии, валидация, тест-деплой. */
@Controller('api/dev/templates')
@UseGuards(SessionGuard, DevGuard)
export class DevTemplatesController {
  constructor(
    @InjectRepository(ServerTemplate)
    private readonly templateRepo: Repository<ServerTemplate>,
    @InjectRepository(StoreTemplate)
    private readonly storeRepo: Repository<StoreTemplate>,
    @InjectRepository(TemplateChannel)
    private readonly channelRepo: Repository<TemplateChannel>,
    @InjectRepository(TemplateCategory)
    private readonly categoryRepo: Repository<TemplateCategory>,
    @InjectRepository(TemplateVersion)
    private readonly versionRepo: Repository<TemplateVersion>,
    private readonly versions: TemplateVersionsService,
    private readonly validation: TemplateValidationService,
    private readonly install: TemplateInstallService,
    private readonly audit: AdminAuditService,
    @Inject(Client) private readonly discord: Client,
  ) {}

  /** Cards for the list screen: cover, status, price, sales, size. */
  @Get()
  @Header('Cache-Control', 'no-store')
  async list(@Query('q') q?: string, @Query('status') status?: string, @Query('category') category?: string) {
    const [templates, storeRows, counts, latestVersions] = await Promise.all([
      this.templateRepo.find(),
      this.storeRepo.find(),
      // One grouped query instead of loading every child of every template.
      this.channelRepo
        .createQueryBuilder('c')
        .select('c.template_id', 'templateId')
        .addSelect('COUNT(*)::int', 'channels')
        .groupBy('c.template_id')
        .getRawMany<{ templateId: string; channels: number }>(),
      this.versionRepo
        .createQueryBuilder('v')
        .select('v.template_id', 'templateId')
        .addSelect('MAX(v.version)::int', 'version')
        .groupBy('v.template_id')
        .getRawMany<{ templateId: string; version: number }>(),
    ]);

    const storeByTemplate = new Map(storeRows.map((s) => [s.templateId, s]));
    const channelsByTemplate = new Map(counts.map((c) => [c.templateId, c.channels]));
    const versionByTemplate = new Map(latestVersions.map((v) => [v.templateId, v.version]));

    const query = q?.trim().toLowerCase();
    return templates
      .map((t) => {
        const store = storeByTemplate.get(t.id);
        return {
          id: t.id,
          name: t.name,
          description: t.description,
          iconUrl: t.iconUrl,
          coverImageUrl: store?.coverImageUrl ?? null,
          // No store row means the template exists but was never listed.
          status: store ? store.status : 'unlisted',
          price: store?.price ?? null,
          currency: store?.currency ?? 'USD',
          category: store?.category ?? null,
          sales: store?.purchaseCount ?? 0,
          channels: channelsByTemplate.get(t.id) ?? 0,
          latestVersion: versionByTemplate.get(t.id) ?? 0,
          updatedAt: store?.updatedAt ?? null,
        };
      })
      .filter((t) => {
        if (query && !`${t.name} ${t.description ?? ''}`.toLowerCase().includes(query)) return false;
        if (status && t.status !== status) return false;
        if (category && t.category !== category) return false;
        return true;
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  @Get(':id/validate')
  @Header('Cache-Control', 'no-store')
  async validate(@Param('id') id: string) {
    const template = await this.versions.loadFull(id);
    return this.validation.validate(template);
  }

  /** Whole template as one JSON file. */
  @Get(':id/export')
  @Header('Cache-Control', 'no-store')
  exportOne(@Param('id') id: string) {
    return this.versions.exportPlain(id);
  }

  /** Create a new template from an exported JSON file. Existing templates are never changed. */
  @Post('import')
  @RequireCapability('write')
  async importOne(@Req() req: DevRequest, @Body() body: unknown) {
    const created = await this.versions.importPlain(body);
    await this.audit.record(req, {
      action: 'template.import',
      objectType: 'template',
      objectId: created.id,
      after: { name: created.name },
    });
    return { id: created.id, name: created.name };
  }

  @Post(':id/duplicate')
  @RequireCapability('write')
  async duplicate(@Req() req: DevRequest, @Param('id') id: string, @Body() body: { name?: string }) {
    const copy = await this.versions.duplicate(id, body?.name);
    await this.audit.record(req, {
      action: 'template.duplicate',
      objectType: 'template',
      objectId: id,
      after: { newTemplateId: copy.id, name: copy.name },
    });
    return copy;
  }

  // ── Versions ─────────────────────────────────────────────

  @Get(':id/versions')
  @Header('Cache-Control', 'no-store')
  versionList(@Param('id') id: string) {
    return this.versions.list(id);
  }

  @Post(':id/versions')
  @RequireCapability('write')
  async createVersion(@Req() req: DevRequest, @Param('id') id: string, @Body() body: { note?: string }) {
    // Publishing without passing validation is how a broken template reaches
    // buyers — so the check is enforced here, not only in the UI.
    const template = await this.versions.loadFull(id);
    const result = this.validation.validate(template);
    if (!result.ok) {
      throw new BadRequestException({
        message: 'Template has validation errors',
        issues: result.issues.filter((i) => i.severity === 'error'),
      });
    }
    const version = await this.versions.snapshot(id, {
      note: body?.note ?? null,
      createdBy: req.devUser!.discordId,
    });
    await this.audit.record(req, {
      action: 'template.version_created',
      objectType: 'template',
      objectId: id,
      objectLabel: template.name,
      after: { version: version.version, note: version.note },
    });
    return { id: version.id, version: version.version, createdAt: version.createdAt };
  }

  @Post(':id/versions/:versionId/restore')
  @RequireCapability('write')
  async restoreVersion(
    @Req() req: DevRequest,
    @Param('id') id: string,
    @Param('versionId') versionId: string,
  ) {
    const version = await this.versions.getSnapshot(versionId);
    if (!version || version.templateId !== id) throw new NotFoundException('Version not found');
    const result = await this.versions.restore(versionId, req.devUser!.discordId);
    await this.audit.record(req, {
      action: 'template.version_restored',
      objectType: 'template',
      objectId: id,
      after: { restoredTo: result.restoredTo },
    });
    return result;
  }

  // ── Structure ────────────────────────────────────────────

  /**
   * Bulk reorder after a drag (ТЗ: drag and drop, перетаскивание между
   * категориями). One request per drop instead of N PATCHes, so the tree can
   * never end up half-saved.
   */
  @Post(':id/reorder')
  @RequireCapability('write')
  async reorder(
    @Req() req: DevRequest,
    @Param('id') id: string,
    @Body()
    body: {
      categories?: { id: string; position: number }[];
      channels?: { id: string; position: number; categoryName: string | null }[];
    },
  ) {
    const template = await this.templateRepo.findOne({ where: { id } });
    if (!template) throw new NotFoundException('Template not found');

    for (const c of body?.categories ?? []) {
      await this.categoryRepo.update({ id: c.id, templateId: id }, { position: c.position });
    }
    for (const c of body?.channels ?? []) {
      await this.channelRepo.update(
        { id: c.id, templateId: id },
        { position: c.position, categoryName: c.categoryName },
      );
    }
    await this.audit.record(req, {
      action: 'template.reorder',
      objectType: 'template',
      objectId: id,
      after: {
        categories: body?.categories?.length ?? 0,
        channels: body?.channels?.length ?? 0,
      },
    });
    return { ok: true };
  }

  // ── Test deploy ──────────────────────────────────────────

  /** Guilds the bot can deploy into — the picker for a test run. */
  @Get('deploy-targets')
  @Header('Cache-Control', 'no-store')
  deployTargets() {
    return [...this.discord.guilds.cache.values()]
      .map((g) => ({
        guildId: g.id,
        name: g.name,
        iconUrl: g.iconURL({ size: 64 }),
        members: g.memberCount ?? 0,
      }))
      .sort((a, b) => a.members - b.members)
      .slice(0, 50);
  }

  @Post(':id/test-deploy')
  @RequireCapability('write')
  async testDeploy(
    @Req() req: DevRequest,
    @Param('id') id: string,
    @Body() body: { guildId?: string },
  ) {
    const guildId = body?.guildId?.trim();
    if (!guildId) throw new BadRequestException('guildId required');
    const guild = this.discord.guilds.cache.get(guildId);
    if (!guild) throw new NotFoundException('Bot is not on that server');

    const report = await this.install.install(guildId, id);
    await this.audit.record(req, {
      action: 'template.test_deploy',
      objectType: 'template',
      objectId: id,
      objectLabel: guild.name,
      after: { guildId, ok: report.ok, summary: report.summary as unknown as Record<string, unknown> },
    });
    return report;
  }
}
