import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export type TicketStatus = 'open' | 'claimed' | 'review' | 'closed';
export type TicketMode = 'channel' | 'thread';

/** Per-guild ticket settings. Missing row = defaults (module OFF). */
@Entity('ticket_settings')
export class TicketSettings {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  /** OFF until the owner turns it on — a release never changes a live server by itself. */
  @Column({ type: 'boolean', default: false })
  enabled: boolean;

  @Column({ name: 'log_channel_id', type: 'varchar', length: 32, nullable: true })
  logChannelId: string | null;

  @Column({ name: 'panel_channel_id', type: 'varchar', length: 32, nullable: true })
  panelChannelId: string | null;
  @Column({ name: 'panel_message_id', type: 'varchar', length: 32, nullable: true })
  panelMessageId: string | null;
  @Column({ name: 'panel_title', type: 'varchar', length: 200, default: '🎫 Need help?' })
  panelTitle: string;
  @Column({ name: 'panel_text', type: 'varchar', length: 1500, default: 'Pick a topic below — a private chat with our team opens only for you.' })
  panelText: string;
  @Column({ name: 'panel_color', type: 'varchar', length: 9, default: '#b4a6ff' })
  panelColor: string;
  /** 'buttons' | 'menu' */
  @Column({ name: 'panel_style', type: 'varchar', length: 8, default: 'buttons' })
  panelStyle: string;

  @Column({ name: 'max_open', type: 'int', default: 2 })
  maxOpen: number;
  @Column({ name: 'cooldown_min', type: 'int', default: 5 })
  cooldownMin: number;
  @Column({ name: 'blocked_role_id', type: 'varchar', length: 32, nullable: true })
  blockedRoleId: string | null;

  @Column({ name: 'auto_close', type: 'boolean', default: true })
  autoClose: boolean;
  @Column({ name: 'warn_hours', type: 'int', default: 24 })
  warnHours: number;
  @Column({ name: 'close_hours', type: 'int', default: 48 })
  closeHours: number;

  @Column({ name: 'nudge', type: 'boolean', default: false })
  nudge: boolean;
  @Column({ name: 'nudge_min', type: 'int', default: 30 })
  nudgeMin: number;
  @Column({ name: 'nudge_role_id', type: 'varchar', length: 32, nullable: true })
  nudgeRoleId: string | null;

  @Column({ name: 'hours_on', type: 'boolean', default: false })
  hoursOn: boolean;
  /** "HH:MM" */
  @Column({ name: 'hours_from', type: 'varchar', length: 5, default: '10:00' })
  hoursFrom: string;
  @Column({ name: 'hours_to', type: 'varchar', length: 5, default: '22:00' })
  hoursTo: string;
  @Column({ name: 'hours_tz', type: 'varchar', length: 64, default: 'UTC' })
  hoursTz: string;

  @Column({ name: 'priority_role_ids', type: 'text', array: true, default: () => "'{}'::text[]" })
  priorityRoleIds: string[];

  /** [{ name, text }] */
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  snippets: { name: string; text: string }[];

  @Column({ name: 'dm_transcript', type: 'boolean', default: true })
  dmTranscript: boolean;
  @Column({ type: 'boolean', default: true })
  rating: boolean;
  @Column({ name: 'claim_lock', type: 'boolean', default: false })
  claimLock: boolean;
  @Column({ name: 'member_card', type: 'boolean', default: true })
  memberCard: boolean;

  /** Hours after closing before the channel/thread is deleted (0 = keep until someone deletes it). */
  @Column({ name: 'delete_after_hours', type: 'int', default: 24 })
  deleteAfterHours: number;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}

@Entity('ticket_categories')
@Index(['guildId', 'position'])
export class TicketCategory {
  @PrimaryGeneratedColumn('uuid')
  id: string;
  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;
  @Column({ type: 'int', default: 0 })
  position: number;
  @Column({ type: 'varchar', length: 64, default: '🎫' })
  emoji: string;
  @Column({ type: 'varchar', length: 80 })
  name: string;
  @Column({ type: 'varchar', length: 100, default: '' })
  description: string;
  @Column({ name: 'staff_role_ids', type: 'text', array: true, default: () => "'{}'::text[]" })
  staffRoleIds: string[];
  @Column({ type: 'varchar', length: 8, default: 'channel' })
  mode: TicketMode;
  /** Channel mode: Discord category to create channels in. */
  @Column({ name: 'parent_id', type: 'varchar', length: 32, nullable: true })
  parentId: string | null;
  /** Thread mode: text channel the private threads live in. */
  @Column({ name: 'thread_channel_id', type: 'varchar', length: 32, nullable: true })
  threadChannelId: string | null;
  @Column({ type: 'varchar', length: 60, default: 'ticket-{number}' })
  naming: string;
  @Column({ type: 'varchar', length: 1500, default: 'Hi {user}! Thanks for reaching out — describe your issue and the team will reply soon.' })
  welcome: string;
  @Column({ type: 'text', array: true, default: () => "'{}'::text[]" })
  questions: string[];
  @Column({ name: 'is_application', type: 'boolean', default: false })
  isApplication: boolean;
  @Column({ name: 'approve_role_id', type: 'varchar', length: 32, nullable: true })
  approveRoleId: string | null;
}

@Entity('tickets')
@Index(['guildId', 'number'], { unique: true })
@Index(['guildId', 'status'])
@Index(['guildId', 'userId'])
export class Ticket {
  @PrimaryGeneratedColumn('uuid')
  id: string;
  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;
  @Column({ type: 'int' })
  number: number;
  @Column({ name: 'category_id', type: 'varchar', length: 36, nullable: true })
  categoryId: string | null;
  @Column({ name: 'category_name', type: 'varchar', length: 80, default: '' })
  categoryName: string;
  @Column({ name: 'category_emoji', type: 'varchar', length: 64, default: '🎫' })
  categoryEmoji: string;
  @Column({ name: 'user_id', type: 'varchar', length: 32 })
  userId: string;
  @Column({ name: 'user_tag', type: 'varchar', length: 64 })
  userTag: string;
  @Column({ name: 'channel_id', type: 'varchar', length: 32, nullable: true })
  @Index()
  channelId: string | null;
  @Column({ type: 'varchar', length: 8, default: 'channel' })
  mode: TicketMode;
  @Column({ type: 'varchar', length: 8, default: 'open' })
  status: TicketStatus;
  @Column({ type: 'boolean', default: false })
  priority: boolean;
  @Column({ name: 'claimed_by', type: 'varchar', length: 32, nullable: true })
  claimedBy: string | null;
  @Column({ name: 'claimed_tag', type: 'varchar', length: 64, nullable: true })
  claimedTag: string | null;
  /** [{ q, a }] */
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  answers: { q: string; a: string }[];
  @Column({ name: 'first_response_at', type: 'timestamptz', nullable: true })
  firstResponseAt: Date | null;
  @Column({ name: 'last_user_at', type: 'timestamptz', nullable: true })
  lastUserAt: Date | null;
  @Column({ name: 'last_staff_at', type: 'timestamptz', nullable: true })
  lastStaffAt: Date | null;
  @Column({ name: 'warned_at', type: 'timestamptz', nullable: true })
  warnedAt: Date | null;
  @Column({ name: 'nudged_at', type: 'timestamptz', nullable: true })
  nudgedAt: Date | null;
  @Column({ name: 'closed_at', type: 'timestamptz', nullable: true })
  closedAt: Date | null;
  @Column({ name: 'closed_by', type: 'varchar', length: 64, nullable: true })
  closedBy: string | null;
  @Column({ name: 'close_reason', type: 'varchar', length: 400, nullable: true })
  closeReason: string | null;
  @Column({ type: 'int', nullable: true })
  rating: number | null;
  /** Random token for the transcript page link. */
  @Column({ name: 'transcript_token', type: 'varchar', length: 40, nullable: true })
  @Index({ unique: true })
  transcriptToken: string | null;
  /** Channel/thread deleted on Discord. */
  @Column({ type: 'boolean', default: false })
  deleted: boolean;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}

/** Saved conversation of a closed ticket. */
@Entity('ticket_messages')
@Index(['ticketId', 'createdAt'])
export class TicketMessage {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id: string;
  @Column({ name: 'ticket_id', type: 'varchar', length: 36 })
  ticketId: string;
  @Column({ name: 'author_id', type: 'varchar', length: 32 })
  authorId: string;
  @Column({ name: 'author_name', type: 'varchar', length: 80 })
  authorName: string;
  @Column({ name: 'author_avatar', type: 'varchar', length: 300, nullable: true })
  authorAvatar: string | null;
  @Column({ name: 'is_bot', type: 'boolean', default: false })
  isBot: boolean;
  @Column({ name: 'is_staff', type: 'boolean', default: false })
  isStaff: boolean;
  @Column({ type: 'text', default: '' })
  content: string;
  /** [{ title?, description?, fields? }] — embeds flattened to text */
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  embeds: { title?: string; description?: string; fields?: { name: string; value: string }[] }[];
  /** [{ name, url, contentType? }] */
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  attachments: { name: string; url: string; contentType?: string | null }[];
  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
