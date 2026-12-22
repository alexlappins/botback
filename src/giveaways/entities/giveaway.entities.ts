import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, PrimaryGeneratedColumn, Unique, UpdateDateColumn } from 'typeorm';

export type GiveawayStatus = 'scheduled' | 'live' | 'ended' | 'cancelled';
export type StartMode = 'now' | 'schedule' | 'stream' | 'goal';

/** Who may enter. Zero / empty = not required. */
export interface GiveawayReq {
  roleId: string | null;
  level: number;
  /** XP-earning messages in the last 7 days (counted from the XP log, so cooldown applies). */
  msgs7: number;
  /** Minutes of streams watched in the last 30 days (watch XP ticks). */
  watchMin: number;
  /** Discord account age in days. */
  accountDays: number;
  /** Must have joined the server before the giveaway started. */
  joinedBefore: boolean;
  /** No warn/timeout/kick/ban in the last 30 days. */
  clean: boolean;
  /** Linked Twitch account. */
  linked: boolean;
}

export interface GiveawayWinner {
  userId: string;
  tag: string;
  avatar: string | null;
  claimed: boolean;
  /** Claim deadline (null = no claim step). */
  deadline: string | null;
  /** Given code (only after claim). */
  code: string | null;
  /** This place was re-drawn (the person did not claim in time or was rerolled). */
  replaced: boolean;
}

export const DEFAULT_REQ: GiveawayReq = { roleId: null, level: 0, msgs7: 0, watchMin: 0, accountDays: 0, joinedBefore: false, clean: false, linked: false };

@Entity('giveaway_settings')
export class GiveawaySettings {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;
  /** OFF until the owner turns it on. */
  @Column({ type: 'boolean', default: false })
  enabled: boolean;
  @Column({ name: 'log_channel_id', type: 'varchar', length: 32, nullable: true })
  logChannelId: string | null;
  @Column({ name: 'manager_role_ids', type: 'text', array: true, default: () => "'{}'::text[]" })
  managerRoleIds: string[];
  @Column({ name: 'blacklist_role_id', type: 'varchar', length: 32, nullable: true })
  blacklistRoleId: string | null;
  @Column({ name: 'dm_enabled', type: 'boolean', default: true })
  dmEnabled: boolean;
  @Column({ name: 'dm_template', type: 'varchar', length: 1500, nullable: true })
  dmTemplate: string | null;
  @Column({ name: 'winner_card', type: 'boolean', default: true })
  winnerCard: boolean;
  @Column({ name: 'default_color', type: 'varchar', length: 9, default: '#ffda78' })
  defaultColor: string;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}

/** Fields shared by a giveaway and a template. */
export interface GiveawayDraft {
  prize: string;
  description: string;
  imageUrl: string | null;
  color: string;
  winnerCount: number;
  durationMin: number;
  channelId: string | null;
  pingRoleId: string | null;
  req: GiveawayReq;
  bonus: { roleId: string; entries: number }[];
  levelBonus: boolean;
  claim: boolean;
  claimHours: number;
  /** One code per line — handed out on claim. Never sent to the browser in lists. */
  codes: string[];
  endWithStream: boolean;
}

@Entity('giveaways')
@Index(['guildId', 'status'])
@Index(['guildId', 'number'], { unique: true })
export class Giveaway implements GiveawayDraft {
  @PrimaryGeneratedColumn('uuid')
  id: string;
  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;
  @Column({ type: 'int' })
  number: number;
  @Column({ type: 'varchar', length: 200 })
  prize: string;
  @Column({ type: 'varchar', length: 1000, default: '' })
  description: string;
  @Column({ name: 'image_url', type: 'varchar', length: 500, nullable: true })
  imageUrl: string | null;
  @Column({ type: 'varchar', length: 9, default: '#ffda78' })
  color: string;
  @Column({ name: 'winner_count', type: 'int', default: 1 })
  winnerCount: number;
  @Column({ name: 'duration_min', type: 'int', default: 1440 })
  durationMin: number;
  @Column({ name: 'channel_id', type: 'varchar', length: 32, nullable: true })
  channelId: string | null;
  @Column({ name: 'message_id', type: 'varchar', length: 32, nullable: true })
  messageId: string | null;
  @Column({ name: 'ping_role_id', type: 'varchar', length: 32, nullable: true })
  pingRoleId: string | null;
  @Column({ name: 'host_id', type: 'varchar', length: 32, nullable: true })
  hostId: string | null;
  @Column({ name: 'host_tag', type: 'varchar', length: 64, default: '' })
  hostTag: string;
  @Column({ type: 'varchar', length: 10, default: 'scheduled' })
  status: GiveawayStatus;
  @Column({ name: 'start_mode', type: 'varchar', length: 10, default: 'now' })
  startMode: StartMode;
  @Column({ name: 'starts_at', type: 'timestamptz', nullable: true })
  startsAt: Date | null;
  @Column({ name: 'ends_at', type: 'timestamptz', nullable: true })
  endsAt: Date | null;
  @Column({ name: 'end_with_stream', type: 'boolean', default: false })
  endWithStream: boolean;
  @Column({ name: 'stream_sub_id', type: 'varchar', length: 40, nullable: true })
  streamSubId: string | null;
  @Column({ type: 'jsonb' })
  req: GiveawayReq;
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  bonus: { roleId: string; entries: number }[];
  @Column({ name: 'level_bonus', type: 'boolean', default: false })
  levelBonus: boolean;
  @Column({ type: 'boolean', default: false })
  claim: boolean;
  @Column({ name: 'claim_hours', type: 'int', default: 24 })
  claimHours: number;
  @Column({ type: 'text', array: true, default: () => "'{}'::text[]" })
  codes: string[];
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  winners: GiveawayWinner[];
  /** Random seed + hash of the entry list, saved when winners are drawn (Verify button). */
  @Column({ name: 'draw_proof', type: 'jsonb', nullable: true })
  drawProof: { seed: string; entrants: number; tickets: number; listHash: string; at: string } | null;
  @Column({ name: 'template_id', type: 'varchar', length: 36, nullable: true })
  templateId: string | null;
  @Column({ name: 'ended_at', type: 'timestamptz', nullable: true })
  endedAt: Date | null;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}

@Entity('giveaway_entries')
@Unique(['giveawayId', 'userId'])
export class GiveawayEntry {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id: string;
  @Column({ name: 'giveaway_id', type: 'varchar', length: 36 })
  @Index()
  giveawayId: string;
  @Column({ name: 'user_id', type: 'varchar', length: 32 })
  userId: string;
  @Column({ name: 'user_tag', type: 'varchar', length: 64 })
  userTag: string;
  @Column({ type: 'int', default: 1 })
  tickets: number;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}

export type TemplateTrigger = 'manual' | 'weekly' | 'stream' | 'goal';

@Entity('giveaway_templates')
@Index(['guildId'])
export class GiveawayTemplate {
  @PrimaryGeneratedColumn('uuid')
  id: string;
  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;
  @Column({ type: 'varchar', length: 80 })
  name: string;
  @Column({ type: 'jsonb' })
  draft: GiveawayDraft;
  @Column({ type: 'varchar', length: 10, default: 'manual' })
  trigger: TemplateTrigger;
  /** weekly: 0 = Sunday … 6 */
  @Column({ type: 'int', default: 0 })
  weekday: number;
  /** weekly: "HH:MM" in tz */
  @Column({ type: 'varchar', length: 5, default: '18:00' })
  time: string;
  @Column({ type: 'varchar', length: 64, default: 'UTC' })
  tz: string;
  /** goal: name of the goal (repeat laps create new rows with the same name). */
  @Column({ name: 'goal_name', type: 'varchar', length: 60, nullable: true })
  goalName: string | null;
  @Column({ type: 'boolean', default: true })
  active: boolean;
  @Column({ name: 'last_run_at', type: 'timestamptz', nullable: true })
  lastRunAt: Date | null;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
