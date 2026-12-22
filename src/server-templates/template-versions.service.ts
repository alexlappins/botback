import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import { ServerTemplate } from './entities/server-template.entity';
import { TemplateVersion } from './entities/template-version.entity';
import { cleanModules } from './template-modules';

/** Child collections captured in a snapshot, with the table they restore into. */
const CHILDREN: { key: string; table: string }[] = [
  { key: 'roles', table: 'template_roles' },
  { key: 'categories', table: 'template_categories' },
  { key: 'channels', table: 'template_channels' },
  { key: 'messages', table: 'template_messages' },
  { key: 'reactionRoles', table: 'template_reaction_roles' },
  { key: 'logChannels', table: 'template_log_channels' },
  { key: 'emojis', table: 'template_emojis' },
  { key: 'stickers', table: 'template_stickers' },
  { key: 'categoryGrants', table: 'template_category_grants' },
  { key: 'welcomeVariants', table: 'template_welcome_variants' },
  { key: 'goodbyeVariants', table: 'template_goodbye_variants' },
];

const RELATIONS = Object.fromEntries(CHILDREN.map((c) => [c.key, true]));

/**
 * Leveling config of a template lives in its own tables (no ORM relation on
 * ServerTemplate), so export/import carries it under these extra keys.
 */
const LEVELING_LISTS: { key: string; table: string }[] = [
  { key: 'levelingTiers', table: 'template_tiers' },
  { key: 'levelingRoleRewards', table: 'template_role_rewards' },
  { key: 'levelingNoXpChannels', table: 'template_no_xp_channels' },
  { key: 'levelingNoXpRoles', table: 'template_no_xp_roles' },
];
const LEVELING_SETTINGS = { key: 'levelingSettings', table: 'template_leveling_settings' };
const NON_SCALAR_KEYS = new Set([
  ...CHILDREN.map((c) => c.key),
  ...LEVELING_LISTS.map((c) => c.key),
  LEVELING_SETTINGS.key,
  'id',
  'createdAt',
  'updatedAt',
  'format',
]);

@Injectable()
export class TemplateVersionsService {
  private readonly logger = new Logger(TemplateVersionsService.name);

  constructor(
    @InjectRepository(ServerTemplate)
    private readonly templateRepo: Repository<ServerTemplate>,
    @InjectRepository(TemplateVersion)
    private readonly versionRepo: Repository<TemplateVersion>,
    private readonly dataSource: DataSource,
  ) {}

  /** Template + every child, loaded one query per relation (no cartesian blowup). */
  async loadFull(templateId: string): Promise<ServerTemplate> {
    const template = await this.templateRepo.findOne({
      where: { id: templateId },
      relations: RELATIONS,
      relationLoadStrategy: 'query',
    });
    if (!template) throw new NotFoundException('Template not found');
    return template;
  }

  async snapshot(
    templateId: string,
    opts: { note?: string | null; createdBy?: string | null } = {},
  ): Promise<TemplateVersion> {
    const full = await this.loadFull(templateId);
    const last = await this.versionRepo.findOne({
      where: { templateId },
      order: { version: 'DESC' },
    });

    const summary: Record<string, number> = {};
    for (const child of CHILDREN) {
      summary[child.key] = ((full as unknown as Record<string, unknown[]>)[child.key] ?? []).length;
    }

    return this.versionRepo.save(
      this.versionRepo.create({
        templateId,
        version: (last?.version ?? 0) + 1,
        snapshot: JSON.parse(JSON.stringify(full)) as Record<string, unknown>,
        note: opts.note ?? null,
        createdBy: opts.createdBy ?? null,
        summary,
      }),
    );
  }

  list(templateId: string): Promise<TemplateVersion[]> {
    return this.versionRepo.find({
      where: { templateId },
      order: { version: 'DESC' },
      select: ['id', 'templateId', 'version', 'note', 'createdBy', 'summary', 'createdAt'],
      take: 50,
    });
  }

  getSnapshot(versionId: string): Promise<TemplateVersion | null> {
    return this.versionRepo.findOne({ where: { id: versionId } });
  }

  /**
   * Replace the template's current content with a snapshot.
   *
   * Runs in one transaction and takes a safety snapshot first — restoring is
   * itself an edit, and losing the state you rolled back FROM is the classic
   * way to make a bad situation worse.
   */
  async restore(versionId: string, actorId?: string): Promise<{ restoredTo: number }> {
    const version = await this.versionRepo.findOne({ where: { id: versionId } });
    if (!version) throw new NotFoundException('Version not found');

    await this.snapshot(version.templateId, {
      note: `auto-backup before restoring v${version.version}`,
      createdBy: actorId ?? null,
    });

    const snap = version.snapshot as Record<string, unknown>;
    await this.dataSource.transaction(async (manager) => {
      // Scalar fields of the template itself.
      const scalars: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(snap)) {
        if (CHILDREN.some((c) => c.key === key)) continue;
        if (key === 'id' || key === 'createdAt' || key === 'updatedAt') continue;
        scalars[key] = value;
      }
      await manager.getRepository(ServerTemplate).update({ id: version.templateId }, scalars);

      for (const child of CHILDREN) {
        await manager.query(`DELETE FROM ${child.table} WHERE template_id = $1`, [
          version.templateId,
        ]);
        const rows = (snap[child.key] as Record<string, unknown>[] | undefined) ?? [];
        if (!rows.length) continue;
        // Re-insert through the entity metadata so column mapping stays correct
        // even as entities gain fields.
        const meta = this.dataSource.entityMetadatas.find((m) => m.tableName === child.table);
        if (!meta) continue;
        const repo = manager.getRepository(meta.target as never);
        const fresh = rows.map((r) => {
          const copy = { ...r, templateId: version.templateId };
          delete (copy as Record<string, unknown>).id;
          return copy;
        });
        await repo.insert(fresh as never);
      }
    });

    return { restoredTo: version.version };
  }

  /** Deep clone into a brand-new template (ТЗ: дублирование одной кнопкой). */
  /** Whole template as one plain JSON object (same shape `importPlain` accepts). */
  async exportPlain(templateId: string): Promise<Record<string, unknown>> {
    const full = await this.loadFull(templateId);
    const plain = JSON.parse(JSON.stringify(full)) as Record<string, unknown>;
    for (const list of LEVELING_LISTS) {
      const meta = this.dataSource.entityMetadatas.find((m) => m.tableName === list.table);
      plain[list.key] = meta
        ? await this.dataSource.getRepository(meta.target as never).find({ where: { templateId } as never })
        : [];
    }
    const settingsMeta = this.dataSource.entityMetadatas.find(
      (m) => m.tableName === LEVELING_SETTINGS.table,
    );
    plain[LEVELING_SETTINGS.key] = settingsMeta
      ? await this.dataSource
          .getRepository(settingsMeta.target as never)
          .findOne({ where: { templateId } as never })
      : null;
    plain.format = 'levelup-template/1';
    return JSON.parse(JSON.stringify(plain)) as Record<string, unknown>;
  }

  /**
   * Create a NEW template from a plain JSON object (see `exportPlain`). Runs in
   * one transaction: either the whole template appears, or nothing does. Never
   * touches existing templates; ids in the input are ignored.
   */
  async importPlain(input: unknown): Promise<ServerTemplate> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new BadRequestException('Template file must be a JSON object');
    }
    const plain = input as Record<string, unknown>;
    const name = typeof plain.name === 'string' ? plain.name.trim() : '';
    if (!name) throw new BadRequestException('Template file has no "name"');

    const scalars: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(plain)) {
      if (NON_SCALAR_KEYS.has(key)) continue;
      if (key === 'modules') {
        scalars.modules = cleanModules(value);
        continue;
      }
      if (value !== null && typeof value === 'object') continue;
      scalars[key] = value;
    }
    scalars.name = name;

    const rowsOf = (key: string): Record<string, unknown>[] => {
      const v = plain[key];
      if (v === undefined || v === null) return [];
      if (!Array.isArray(v)) throw new BadRequestException(`"${key}" must be a list`);
      return v.filter((r) => r && typeof r === 'object') as Record<string, unknown>[];
    };

    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(ServerTemplate);
      const created = await repo.save(repo.create(scalars as never));
      const newId = (created as unknown as ServerTemplate).id;

      for (const child of [...CHILDREN, ...LEVELING_LISTS]) {
        const rows = rowsOf(child.key);
        if (!rows.length) continue;
        const meta = this.dataSource.entityMetadatas.find((m) => m.tableName === child.table);
        if (!meta) continue;
        const copies = rows.map((r) => {
          const copy: Record<string, unknown> = { ...r, templateId: newId };
          delete copy.id;
          delete copy.createdAt;
          delete copy.updatedAt;
          return copy;
        });
        await manager.getRepository(meta.target as never).insert(copies as never);
      }

      const settings = plain[LEVELING_SETTINGS.key];
      if (settings && typeof settings === 'object' && !Array.isArray(settings)) {
        const meta = this.dataSource.entityMetadatas.find(
          (m) => m.tableName === LEVELING_SETTINGS.table,
        );
        if (meta) {
          const row: Record<string, unknown> = { ...(settings as Record<string, unknown>), templateId: newId };
          delete row.createdAt;
          delete row.updatedAt;
          await manager.getRepository(meta.target as never).insert(row as never);
        }
      }
      return created as unknown as ServerTemplate;
    });
  }

  async duplicate(templateId: string, newName?: string): Promise<ServerTemplate> {
    const full = await this.loadFull(templateId);
    const plain = JSON.parse(JSON.stringify(full)) as Record<string, unknown>;

    const scalars: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(plain)) {
      if (CHILDREN.some((c) => c.key === key)) continue;
      if (key === 'id' || key === 'createdAt' || key === 'updatedAt') continue;
      scalars[key] = value;
    }
    scalars.name = newName?.trim() || `${full.name} (copy)`;

    const created = await this.templateRepo.save(
      this.templateRepo.create(scalars as never),
    );
    const newId = (created as unknown as ServerTemplate).id;

    for (const child of CHILDREN) {
      const rows = (plain[child.key] as Record<string, unknown>[] | undefined) ?? [];
      if (!rows.length) continue;
      const meta = this.dataSource.entityMetadatas.find((m) => m.tableName === child.table);
      if (!meta) continue;
      const repo = this.dataSource.getRepository(meta.target as never);
      const copies = rows.map((r) => {
        const copy = { ...r, templateId: newId };
        delete (copy as Record<string, unknown>).id;
        return copy;
      });
      await repo.insert(copies as never);
    }
    return created as unknown as ServerTemplate;
  }
}
