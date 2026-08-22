import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * Immutable snapshot of a whole template (ТЗ этап 4: версионирование).
 *
 * Two jobs:
 *   1. History — see what changed, roll back a bad edit.
 *   2. Stability for buyers — a purchase pins the version it bought, so
 *      editing a published template can never break servers already sold.
 */
@Entity('template_versions')
@Index('template_versions_template_idx', ['templateId', 'version'])
export class TemplateVersion {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'template_id', type: 'uuid' })
  templateId: string;

  /** Monotonic per template, starting at 1. */
  @Column({ type: 'int' })
  version: number;

  /** Full template + children, exactly as the install service consumes it. */
  @Column({ type: 'jsonb' })
  snapshot: Record<string, unknown>;

  @Column({ type: 'text', nullable: true })
  note: string | null;

  @Column({ name: 'created_by', type: 'varchar', length: 32, nullable: true })
  createdBy: string | null;

  /** Counts of each child kind — lets the history list render без парсинга JSON. */
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  summary: Record<string, number>;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
