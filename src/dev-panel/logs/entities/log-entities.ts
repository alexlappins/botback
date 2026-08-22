import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

/**
 * Structured system log (ТЗ этап 6). Written by a buffered logger — one INSERT
 * per batch, never per line, so logging can't become the bottleneck it is
 * supposed to observe.
 *
 * The physical table is partitioned by month (see the migration); TypeORM only
 * ever talks to the parent, so nothing here has to know about partitions.
 */
/*
 * synchronize:false is REQUIRED, not a preference. TypeORM would try to put a
 * single-column primary key on `id`, and Postgres refuses that on a partitioned
 * table ("unique constraint must include all partitioning columns") — the app
 * then fails to boot at all. This table is owned by the migration.
 */
@Entity({ name: 'system_logs', synchronize: false })
@Index('system_logs_created_idx', ['createdAt'])
@Index('system_logs_level_idx', ['level', 'createdAt'])
@Index('system_logs_module_idx', ['module', 'createdAt'])
export class SystemLog {
  /** Composite PK (id, created_at) — the partition key must be part of it. */
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 8 })
  level: LogLevel;

  /** Nest context — usually the service class name. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  module: string | null;

  @Column({ type: 'text' })
  message: string;

  @Column({ type: 'text', nullable: true })
  stack: string | null;

  /** Correlates entries produced by one request or one event. */
  @Column({ name: 'trace_id', type: 'varchar', length: 64, nullable: true })
  traceId: string | null;

  @Column({ name: 'guild_id', type: 'varchar', length: 32, nullable: true })
  guildId: string | null;

  @Column({ name: 'user_id', type: 'varchar', length: 32, nullable: true })
  userId: string | null;

  @Column({ type: 'jsonb', nullable: true })
  context: Record<string, unknown> | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}

export type ErrorGroupStatus = 'new' | 'in_progress' | 'resolved' | 'ignored';

/**
 * Errors grouped by fingerprint instead of listed flat (ТЗ этап 6). One row per
 * distinct problem, with a triage status — a list of 4000 identical entries
 * tells you nothing about how many problems you actually have.
 */
@Entity('error_groups')
@Index('error_groups_last_seen_idx', ['lastSeenAt'])
export class ErrorGroup {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Hash of type + module + normalised message. */
  @Column({ type: 'varchar', length: 64, unique: true })
  fingerprint: string;

  @Column({ type: 'varchar', length: 128 })
  type: string;

  @Column({ type: 'varchar', length: 64 })
  module: string;

  @Column({ type: 'text' })
  message: string;

  @Column({ type: 'text', nullable: true })
  stack: string | null;

  @Column({ type: 'int', default: 0 })
  count: number;

  /** Distinct guilds hit — a bug on 1 server is not a bug on 300. */
  @Column({ name: 'guild_ids', type: 'text', array: true, default: () => "'{}'::text[]" })
  guildIds: string[];

  @Column({ type: 'varchar', length: 16, default: 'new' })
  status: ErrorGroupStatus;

  @Column({ name: 'first_seen_at', type: 'timestamptz' })
  firstSeenAt: Date;

  @Column({ name: 'last_seen_at', type: 'timestamptz' })
  lastSeenAt: Date;

  @Column({ name: 'assigned_to', type: 'varchar', length: 32, nullable: true })
  assignedTo: string | null;

  @Column({ type: 'text', nullable: true })
  note: string | null;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}

/**
 * Stripe webhook deliveries (ТЗ этап 6: логи интеграций). Stores the payload so
 * a failed event can be replayed by hand instead of asking Stripe to resend.
 */
@Entity('stripe_webhook_logs')
@Index('stripe_webhook_logs_created_idx', ['createdAt'])
export class StripeWebhookLog {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'event_id', type: 'varchar', length: 128 })
  @Index('stripe_webhook_logs_event_idx')
  eventId: string;

  @Column({ name: 'event_type', type: 'varchar', length: 64 })
  eventType: string;

  /** received | processed | failed | replayed */
  @Column({ type: 'varchar', length: 16, default: 'received' })
  status: string;

  @Column({ type: 'text', nullable: true })
  error: string | null;

  @Column({ type: 'jsonb' })
  payload: Record<string, unknown>;

  @Column({ name: 'processed_at', type: 'timestamptz', nullable: true })
  processedAt: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}

/** Discord REST failures: 429s and 5xx, grouped per endpoint (ТЗ этап 6). */
@Entity('discord_api_logs')
@Index('discord_api_logs_created_idx', ['createdAt'])
export class DiscordApiLog {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** rate_limit | server_error */
  @Column({ type: 'varchar', length: 16 })
  kind: string;

  @Column({ type: 'varchar', length: 256 })
  route: string;

  @Column({ type: 'varchar', length: 8, nullable: true })
  method: string | null;

  @Column({ type: 'int', nullable: true })
  status: number | null;

  /** Milliseconds we were told to wait, for rate limits. */
  @Column({ name: 'retry_after_ms', type: 'int', nullable: true })
  retryAfterMs: number | null;

  @Column({ type: 'boolean', default: false })
  global: boolean;

  @Column({ type: 'text', nullable: true })
  message: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
