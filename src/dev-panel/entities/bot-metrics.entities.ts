import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/**
 * Daily metric snapshot, written by a background job (ТЗ §метрики: heavy
 * aggregates must never run inside a dashboard request). Every column is
 * nullable so new metrics can be added without a backfill migration.
 */
@Entity('bot_metric_daily')
export class BotMetricDaily {
  /** UTC date, YYYY-MM-DD. */
  @PrimaryColumn({ type: 'date' })
  day: string;

  /** Guilds the bot is in at snapshot time. */
  @Column({ type: 'int', nullable: true })
  guilds: number | null;

  /**
   * Sum of member counts. Labelled REACH on purpose — one person is in many
   * servers, so this is not a user count (ТЗ §9).
   */
  @Column({ type: 'int', nullable: true })
  reach: number | null;

  /** Distinct users who interacted with the bot, all-time to this day. */
  @Column({ name: 'unique_users', type: 'int', nullable: true })
  uniqueUsers: number | null;

  @Column({ type: 'int', nullable: true })
  installs: number | null;

  @Column({ type: 'int', nullable: true })
  uninstalls: number | null;

  /** Guilds with a command or module event in the last 7 days. */
  @Column({ name: 'active_guilds', type: 'int', nullable: true })
  activeGuilds: number | null;

  @Column({ name: 'premium_active', type: 'int', nullable: true })
  premiumActive: number | null;

  /** Monthly recurring revenue in CENTS. */
  @Column({ name: 'mrr_cents', type: 'int', nullable: true })
  mrrCents: number | null;

  @Column({ type: 'int', nullable: true })
  commands: number | null;

  @Column({ type: 'int', nullable: true })
  errors: number | null;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}

/**
 * One row per user who ever interacted with the bot — the honest denominator
 * for "unique users" (ТЗ §9). Cheap: one UPSERT per interaction, no history.
 */
@Entity('bot_user_activity')
export class BotUserActivity {
  @PrimaryColumn({ name: 'user_id', type: 'varchar', length: 32 })
  userId: string;

  @Column({ name: 'first_seen_at', type: 'timestamptz', default: () => 'NOW()' })
  firstSeenAt: Date;

  @Column({ name: 'last_seen_at', type: 'timestamptz', default: () => 'NOW()' })
  lastSeenAt: Date;
}

/** Guild activity marker feeding the "active server" definition (ТЗ §9). */
@Entity('bot_guild_activity')
export class BotGuildActivity {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @Column({ name: 'last_active_at', type: 'timestamptz', default: () => 'NOW()' })
  lastActiveAt: Date;

  @Column({ name: 'commands_total', type: 'int', default: 0 })
  commandsTotal: number;
}
