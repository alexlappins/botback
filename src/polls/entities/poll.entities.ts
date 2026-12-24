import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, PrimaryGeneratedColumn, Unique, UpdateDateColumn } from 'typeorm';

/** What a person fills in: used by /poll, the dashboard and the "poll on every stream" setup. */
export interface PollDraft {
  question: string;
  options: string[];
  durationMin: number;
  channelId: string | null;
  pingRoleId: string | null;
  /** Names and avatars are neither stored nor shown. */
  anonymous: boolean;
  /** Several answers per person. */
  multiple: boolean;
  /** Numbers stay hidden until the end. */
  secret: boolean;
}

@Entity('poll_settings')
export class PollSettings {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;
  /** Besides admins, these roles may start and end polls. */
  @Column({ name: 'manager_role_ids', type: 'text', array: true, default: () => "'{}'::text[]" })
  managerRoleIds: string[];
  /** Premium: a vote from this role counts more. */
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  weights: { roleId: string; weight: number }[];
  /** Premium: start `streamDraft` when a stream starts, end it with the stream. */
  @Column({ name: 'stream_enabled', type: 'boolean', default: false })
  streamEnabled: boolean;
  @Column({ name: 'stream_draft', type: 'jsonb', nullable: true })
  streamDraft: PollDraft | null;
  @Column({ name: 'last_stream_at', type: 'timestamptz', nullable: true })
  lastStreamAt: Date | null;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}

@Entity('polls')
@Index(['guildId', 'status'])
@Index(['guildId', 'number'], { unique: true })
export class Poll {
  @PrimaryGeneratedColumn('uuid')
  id: string;
  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;
  @Column({ type: 'int' })
  number: number;
  @Column({ name: 'channel_id', type: 'varchar', length: 32 })
  channelId: string;
  @Column({ name: 'message_id', type: 'varchar', length: 32, nullable: true })
  messageId: string | null;
  @Column({ type: 'varchar', length: 200 })
  question: string;
  @Column({ type: 'text', array: true })
  options: string[];
  @Column({ type: 'boolean', default: false })
  anonymous: boolean;
  @Column({ type: 'boolean', default: false })
  multiple: boolean;
  @Column({ type: 'boolean', default: false })
  secret: boolean;
  @Column({ type: 'varchar', length: 8, default: 'live' })
  status: 'live' | 'ended';
  @Column({ name: 'ends_at', type: 'timestamptz' })
  endsAt: Date;
  @Column({ name: 'ended_at', type: 'timestamptz', nullable: true })
  endedAt: Date | null;
  /** Set for polls the bot started with a stream. */
  @Column({ name: 'stream_sub_id', type: 'varchar', length: 40, nullable: true })
  streamSubId: string | null;
  /** Totals, written when the poll ends; the votes themselves are deleted 30 days later. */
  @Column({ type: 'jsonb', nullable: true })
  results: { votes: number[]; voters: number } | null;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}

@Entity('poll_votes')
@Unique(['pollId', 'userId'])
export class PollVote {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id: string;
  @Column({ name: 'poll_id', type: 'uuid' })
  @Index()
  pollId: string;
  /** Needed even in an anonymous poll: one person, one vote. */
  @Column({ name: 'user_id', type: 'varchar', length: 32 })
  userId: string;
  @Column({ type: 'varchar', length: 100, nullable: true })
  name: string | null;
  @Column({ type: 'varchar', length: 300, nullable: true })
  avatar: string | null;
  /** Indexes into Poll.options. */
  @Column({ type: 'int', array: true })
  picks: number[];
  @Column({ type: 'int', default: 1 })
  weight: number;
}

export const POLL_ENTITIES = [PollSettings, Poll, PollVote];
