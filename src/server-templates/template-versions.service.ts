import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import { ServerTemplate } from './entities/server-template.entity';
import { TemplateVersion } from './entities/template-version.entity';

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
