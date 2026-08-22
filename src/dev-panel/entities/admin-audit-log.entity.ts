import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * Every action taken in the dev panel (ТЗ §1). Append-only: there is no update
 * or delete path anywhere in the API, which is the whole point — the log has to
 * be trustworthy even against the people who can use the panel.
 */
@Entity('admin_audit_log')
@Index('admin_audit_log_created_idx', ['createdAt'])
@Index('admin_audit_log_actor_idx', ['actorId', 'createdAt'])
export class AdminAuditLog {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'actor_id', type: 'varchar', length: 32 })
  actorId: string;

  @Column({ name: 'actor_name', type: 'varchar', length: 128, nullable: true })
  actorName: string | null;

  @Column({ name: 'actor_role', type: 'varchar', length: 16, nullable: true })
  actorRole: string | null;

  /** Dotted verb: `premium.grant`, `dev.user.role_change`, `impersonation.start`. */
  @Column({ type: 'varchar', length: 64 })
  action: string;

  /** What was acted on: 'guild' | 'user' | 'template' | 'dev_user' | … */
  @Column({ name: 'object_type', type: 'varchar', length: 32, nullable: true })
  objectType: string | null;

  @Column({ name: 'object_id', type: 'varchar', length: 128, nullable: true })
  objectId: string | null;

  @Column({ name: 'object_label', type: 'varchar', length: 256, nullable: true })
  objectLabel: string | null;

  @Column({ name: 'value_before', type: 'jsonb', nullable: true })
  valueBefore: Record<string, unknown> | null;

  @Column({ name: 'value_after', type: 'jsonb', nullable: true })
  valueAfter: Record<string, unknown> | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  ip: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
