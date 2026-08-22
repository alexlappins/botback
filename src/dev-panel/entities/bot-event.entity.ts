import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** Feed event types (ТЗ §дашборд, лента событий). */
export type BotEventKind =
  | 'install'
  | 'uninstall'
  | 'premium_purchase'
  | 'premium_cancel'
  | 'payment_failed'
  | 'refund'
  | 'template_purchase'
  | 'template_deployed'
  | 'error'
  | 'milestone';

/**
 * Business-level event feed for the dev dashboard. Deliberately separate from
 * `log_events` (per-guild moderation feed): this one is global, owner-facing
 * and carries money-shaped fields.
 */
@Entity('bot_events')
@Index('bot_events_created_idx', ['createdAt'])
@Index('bot_events_kind_created_idx', ['kind', 'createdAt'])
@Index('bot_events_guild_idx', ['guildId', 'createdAt'])
export class BotEvent {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 32 })
  kind: BotEventKind;

  @Column({ name: 'guild_id', type: 'varchar', length: 32, nullable: true })
  guildId: string | null;

  /** Snapshot — the bot may be gone from the guild by the time it is read. */
  @Column({ name: 'guild_name', type: 'varchar', length: 256, nullable: true })
  guildName: string | null;

  @Column({ name: 'member_count', type: 'int', nullable: true })
  memberCount: number | null;

  @Column({ name: 'user_id', type: 'varchar', length: 32, nullable: true })
  userId: string | null;

  @Column({ name: 'user_tag', type: 'varchar', length: 128, nullable: true })
  userTag: string | null;

  /** Money in CENTS, like everywhere else in the project. */
  @Column({ type: 'int', nullable: true })
  amount: number | null;

  @Column({ type: 'varchar', length: 8, nullable: true })
  currency: string | null;

  /** Install source for attribution (stage 8 fills this properly). */
  @Column({ type: 'varchar', length: 64, nullable: true })
  source: string | null;

  /** Kind-specific extras: plan, duration, error module, template name… */
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  meta: Record<string, unknown>;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
