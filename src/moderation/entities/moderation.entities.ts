import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export const MOD_ACTIONS = ['warn', 'timeout', 'untimeout', 'kick', 'ban', 'softban', 'unban', 'note'] as const;
export type ModAction = (typeof MOD_ACTIONS)[number];
export type Severity = 'light' | 'medium' | 'heavy';

export const AUTOMOD_RULES = ['words', 'links', 'invites', 'spam', 'dupes', 'mentions', 'caps', 'emoji', 'zalgo', 'newacc'] as const;
export type AutomodRuleKey = (typeof AUTOMOD_RULES)[number];
/** What the bot does when a rule fires. Every action except plain delete also opens a case. */
export type AutomodAction = 'delete' | 'delete_warn' | 'timeout_10m' | 'timeout_1h' | 'kick';

export interface AutomodRule {
  on: boolean;
  action: AutomodAction;
  severity: Severity;
  /** Rule-specific options (word list, allowed domains, thresholds…). */
  opts: Record<string, unknown>;
}

export interface LadderStep {
  points: number;
  action: 'timeout' | 'kick' | 'ban';
  /** Minutes; 0 = permanent (ban) / ignored (kick). */
  minutes: number;
}

/** Per-guild moderation settings. One row per guild; missing row = defaults. */
@Entity('mod_settings')
export class ModSettings {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  /** Automod/reports master switch. OFF until the owner turns it on — a release never changes a live server by itself. */
  @Column({ type: 'boolean', default: false })
  enabled: boolean;

  @Column({ name: 'log_channel_id', type: 'varchar', length: 32, nullable: true })
  logChannelId: string | null;

  @Column({ name: 'mod_role_ids', type: 'text', array: true, default: () => "'{}'::text[]" })
  modRoleIds: string[];

  @Column({ name: 'admin_role_ids', type: 'text', array: true, default: () => "'{}'::text[]" })
  adminRoleIds: string[];

  @Column({ name: 'dm_enabled', type: 'boolean', default: true })
  dmEnabled: boolean;

  @Column({ name: 'dm_template', type: 'text', nullable: true })
  dmTemplate: string | null;

  @Column({ type: 'text', array: true, default: () => "'{}'::text[]" })
  reasons: string[];

  @Column({ name: 'weight_light', type: 'int', default: 1 })
  weightLight: number;
  @Column({ name: 'weight_medium', type: 'int', default: 2 })
  weightMedium: number;
  @Column({ name: 'weight_heavy', type: 'int', default: 4 })
  weightHeavy: number;

  /** Days without new points after which points expire; 0 = never. */
  @Column({ name: 'decay_days', type: 'int', default: 30 })
  decayDays: number;

  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  ladder: LadderStep[];

  @Column({ name: 'automod', type: 'jsonb', default: () => "'{}'::jsonb" })
  automod: Partial<Record<AutomodRuleKey, AutomodRule>>;

  @Column({ name: 'exempt_role_ids', type: 'text', array: true, default: () => "'{}'::text[]" })
  exemptRoleIds: string[];

  @Column({ name: 'exempt_channel_ids', type: 'text', array: true, default: () => "'{}'::text[]" })
  exemptChannelIds: string[];

  @Column({ name: 'reports_enabled', type: 'boolean', default: false })
  reportsEnabled: boolean;
  @Column({ name: 'reports_channel_id', type: 'varchar', length: 32, nullable: true })
  reportsChannelId: string | null;
  @Column({ name: 'reports_ping_role_id', type: 'varchar', length: 32, nullable: true })
  reportsPingRoleId: string | null;

  @Column({ name: 'appeals_enabled', type: 'boolean', default: false })
  appealsEnabled: boolean;
  @Column({ name: 'appeals_channel_id', type: 'varchar', length: 32, nullable: true })
  appealsChannelId: string | null;
  /** Hours a banned member must wait before appealing. */
  @Column({ name: 'appeal_delay_hours', type: 'int', default: 24 })
  appealDelayHours: number;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}

/** One moderation action (a "case"). Numbered per guild. */
@Entity('mod_cases')
@Index(['guildId', 'number'], { unique: true })
@Index(['guildId', 'userId'])
export class ModCase {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @Column({ type: 'int' })
  number: number;

  @Column({ name: 'user_id', type: 'varchar', length: 32 })
  userId: string;

  @Column({ name: 'user_tag', type: 'varchar', length: 64 })
  userTag: string;

  /** Null = automod. */
  @Column({ name: 'mod_id', type: 'varchar', length: 32, nullable: true })
  modId: string | null;

  @Column({ name: 'mod_tag', type: 'varchar', length: 64 })
  modTag: string;

  @Column({ type: 'varchar', length: 16 })
  action: ModAction;

  @Column({ type: 'varchar', length: 400, default: '' })
  reason: string;

  /** Minutes for timeout / temporary ban; null = permanent or not applicable. */
  @Column({ type: 'int', nullable: true })
  minutes: number | null;

  @Column({ type: 'int', default: 0 })
  points: number;

  /** Text that caused it (automod, reports) — kept as evidence. */
  @Column({ type: 'varchar', length: 1000, nullable: true })
  evidence: string | null;

  /** 'command' | 'automod:<rule>' | 'report' | 'ladder' | 'dashboard' | 'button' */
  @Column({ type: 'varchar', length: 32, default: 'command' })
  source: string;

  /** For temporary bans: when the bot must unban. */
  @Column({ name: 'expires_at', type: 'timestamptz', nullable: true })
  expiresAt: Date | null;

  /** Temp ban already lifted / case reverted. */
  @Column({ type: 'boolean', default: false })
  resolved: boolean;

  @Column({ name: 'log_message_id', type: 'varchar', length: 32, nullable: true })
  logMessageId: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}

export type ReportStatus = 'open' | 'actioned' | 'dismissed';

/** A member's report of a message ("Report message" context menu). */
@Entity('mod_reports')
@Index(['guildId', 'status'])
export class ModReport {
  @PrimaryGeneratedColumn('uuid')
  id: string;
  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;
  @Column({ name: 'reporter_id', type: 'varchar', length: 32 })
  reporterId: string;
  @Column({ name: 'reporter_tag', type: 'varchar', length: 64 })
  reporterTag: string;
  @Column({ name: 'target_id', type: 'varchar', length: 32 })
  targetId: string;
  @Column({ name: 'target_tag', type: 'varchar', length: 64 })
  targetTag: string;
  @Column({ name: 'channel_id', type: 'varchar', length: 32 })
  channelId: string;
  @Column({ name: 'message_id', type: 'varchar', length: 32 })
  messageId: string;
  @Column({ type: 'varchar', length: 1000, default: '' })
  content: string;
  @Column({ type: 'varchar', length: 16, default: 'open' })
  status: ReportStatus;
  @Column({ name: 'handled_by', type: 'varchar', length: 64, nullable: true })
  handledBy: string | null;
  @Column({ name: 'card_message_id', type: 'varchar', length: 32, nullable: true })
  cardMessageId: string | null;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}

export type AppealStatus = 'open' | 'accepted' | 'denied';

/** A ban appeal sent from DMs. */
@Entity('mod_appeals')
@Index(['guildId', 'status'])
export class ModAppeal {
  @PrimaryGeneratedColumn('uuid')
  id: string;
  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;
  @Column({ name: 'user_id', type: 'varchar', length: 32 })
  userId: string;
  @Column({ name: 'user_tag', type: 'varchar', length: 64 })
  userTag: string;
  @Column({ name: 'case_number', type: 'int', nullable: true })
  caseNumber: number | null;
  @Column({ type: 'varchar', length: 1500 })
  text: string;
  @Column({ type: 'varchar', length: 16, default: 'open' })
  status: AppealStatus;
  @Column({ name: 'handled_by', type: 'varchar', length: 64, nullable: true })
  handledBy: string | null;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}

/** One automod trigger — for the overview stats (kept short-term). */
@Entity('mod_automod_hits')
@Index(['guildId', 'createdAt'])
export class ModAutomodHit {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id: string;
  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;
  @Column({ type: 'varchar', length: 16 })
  rule: string;
  @Column({ name: 'user_id', type: 'varchar', length: 32 })
  userId: string;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
