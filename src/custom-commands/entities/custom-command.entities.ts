import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export type CcWhere = 'channel' | 'reply' | 'dm' | 'only';
export type CcRoleMode = 'give' | 'remove' | 'toggle';
export type CcLive = 'any' | 'live' | 'off';
export type ArMode = 'contains' | 'word' | 'exact' | 'starts';

export interface CcResponse {
  type: 'text' | 'embed';
  text: string;
  title: string;
  color: string;
  imageUrl: string | null;
}
export interface CcButton {
  label: string;
  url: string;
}
export interface CcAction {
  roleId: string | null;
  roleMode: CcRoleMode;
  deleteTrigger: boolean;
  react: string;
}
export interface CcCond {
  roleIds: string[];
  blockRoleIds: string[];
  channelIds: string[];
  level: number;
  live: CcLive;
  /** Reply when the stream condition is not met. */
  otherText: string;
}

export const DEFAULT_ACTION: CcAction = { roleId: null, roleMode: 'give', deleteTrigger: false, react: '' };
export const DEFAULT_COND: CcCond = { roleIds: [], blockRoleIds: [], channelIds: [], level: 0, live: 'any', otherText: '' };

@Entity('cc_settings')
export class CcSettings {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;
  /** OFF until the owner turns it on. */
  @Column({ type: 'boolean', default: false })
  enabled: boolean;
  @Column({ type: 'varchar', length: 3, default: '!' })
  prefix: string;
  @Column({ name: 'help_list', type: 'boolean', default: true })
  helpList: boolean;
  /** explain = tell the member why (only they see it); silent = say nothing. */
  @Column({ type: 'varchar', length: 8, default: 'explain' })
  errors: 'explain' | 'silent';
  @Column({ name: 'log_channel_id', type: 'varchar', length: 32, nullable: true })
  logChannelId: string | null;
  /** Id of the /commands guild command we created (only on servers that use custom commands). */
  @Column({ name: 'help_command_id', type: 'varchar', length: 32, nullable: true })
  helpCommandId: string | null;
}

@Entity('custom_commands')
@Index(['guildId', 'name'], { unique: true })
export class CustomCommand {
  @PrimaryGeneratedColumn('uuid')
  id: string;
  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;
  @Column({ type: 'varchar', length: 32 })
  name: string;
  @Column({ type: 'text', array: true, default: () => "'{}'::text[]" })
  aliases: string[];
  @Column({ type: 'varchar', length: 100, default: '' })
  description: string;
  @Column({ type: 'boolean', default: true })
  enabled: boolean;
  @Column({ type: 'boolean', default: true })
  slash: boolean;
  @Column({ type: 'boolean', default: true })
  prefix: boolean;
  @Column({ type: 'jsonb', default: () => "'[]'" })
  responses: CcResponse[];
  @Column({ type: 'jsonb', default: () => "'[]'" })
  buttons: CcButton[];
  @Column({ type: 'varchar', length: 8, default: 'channel' })
  where: CcWhere;
  @Column({ type: 'jsonb', default: () => `'${JSON.stringify(DEFAULT_ACTION)}'` })
  action: CcAction;
  @Column({ type: 'jsonb', default: () => `'${JSON.stringify(DEFAULT_COND)}'` })
  cond: CcCond;
  @Column({ name: 'cooldown_user', type: 'int', default: 0 })
  cooldownUser: number;
  @Column({ name: 'cooldown_server', type: 'int', default: 0 })
  cooldownServer: number;
  /** {count} — goes up on every use; the owner can reset or set it. */
  @Column({ type: 'int', default: 0 })
  counter: number;
  @Column({ type: 'int', default: 0 })
  uses: number;
  @Column({ name: 'last_used_at', type: 'timestamptz', nullable: true })
  lastUsedAt: Date | null;
  /** Id of the guild slash command we created (only commands with this id are ever edited or deleted). */
  @Column({ name: 'discord_command_id', type: 'varchar', length: 32, nullable: true })
  discordCommandId: string | null;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}

@Entity('cc_autoresponses')
@Index(['guildId'])
export class AutoResponse {
  @PrimaryGeneratedColumn('uuid')
  id: string;
  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;
  @Column({ type: 'varchar', length: 100 })
  trigger: string;
  @Column({ type: 'varchar', length: 8, default: 'contains' })
  mode: ArMode;
  @Column({ type: 'varchar', length: 1000, default: '' })
  response: string;
  @Column({ type: 'varchar', length: 64, default: '' })
  react: string;
  @Column({ name: 'channel_ids', type: 'text', array: true, default: () => "'{}'::text[]" })
  channelIds: string[];
  /** Seconds between two replies in the same channel. */
  @Column({ type: 'int', default: 30 })
  cooldown: number;
  @Column({ name: 'ignore_staff', type: 'boolean', default: true })
  ignoreStaff: boolean;
  @Column({ type: 'boolean', default: true })
  enabled: boolean;
  @Column({ type: 'int', default: 0 })
  uses: number;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}

/** Uses per command per day (for the 30-day numbers). */
@Entity('cc_usage_daily')
export class CcUsageDaily {
  @PrimaryColumn({ name: 'command_id', type: 'uuid' })
  commandId: string;
  @PrimaryColumn({ type: 'date' })
  day: string;
  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;
  @Column({ type: 'int', default: 0 })
  n: number;
}
