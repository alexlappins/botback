import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** A Kick channel at least one server follows. Overwritten on every check: Kick allows caching for 24 hours at most. */
@Entity('kick_channels')
export class KickChannel {
  @PrimaryColumn({ name: 'user_id', type: 'varchar', length: 24 })
  userId: string;

  @Column({ type: 'varchar', length: 64 })
  slug: string;

  @Column({ type: 'varchar', length: 80, default: '' })
  name: string;

  @Column({ name: 'avatar_url', type: 'text', nullable: true })
  avatarUrl: string | null;

  /** Active subscriptions, the number Kick itself shows; null = Kick did not say. */
  @Column({ type: 'int', nullable: true })
  subscribers: number | null;

  /** Webhook subscription "stream started / ended"; null = only the minute check works. */
  @Column({ name: 'hook_id', type: 'varchar', length: 40, nullable: true })
  hookId: string | null;

  @Column({ name: 'checked_at', type: 'timestamptz' })
  checkedAt: Date;

  /** Name and picture come from another endpoint and are refreshed less often. */
  @Column({ name: 'named_at', type: 'timestamptz' })
  namedAt: Date;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}

/** Kick channel ↔ Discord server. */
@Entity('kick_links')
@Index('kick_links_guild_user_uq', ['guildId', 'userId'], { unique: true })
export class KickLink {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @Column({ name: 'user_id', type: 'varchar', length: 24 })
  userId: string;

  /** Streams that started before this moment are not announced. */
  @Column({ type: 'timestamptz' })
  since: Date;

  /** Own Discord channel for this streamer; null = the server's common one. */
  @Column({ name: 'discord_channel_id', type: 'varchar', length: 32, nullable: true })
  discordChannelId: string | null;

  /** Premium: announce only while one of these games is on. Empty = always. */
  @Column({ type: 'jsonb', default: () => "'[]'" })
  games: string[];

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}

@Entity('kick_settings')
export class KickSettings {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @Column({ type: 'boolean', default: true })
  enabled: boolean;

  @Column({ name: 'channel_id', type: 'varchar', length: 32, nullable: true })
  channelId: string | null;

  /** none | here | everyone | role */
  @Column({ type: 'varchar', length: 10, default: 'none' })
  ping: string;

  @Column({ name: 'ping_role_id', type: 'varchar', length: 32, nullable: true })
  pingRoleId: string | null;

  @Column({ type: 'text', nullable: true })
  template: string | null;

  /** card | text */
  @Column({ type: 'varchar', length: 8, default: 'card' })
  look: string;

  /** Keep viewers, title and game fresh on the message. */
  @Column({ type: 'boolean', default: true })
  pulse: boolean;

  /** After the stream: true = the story card, false = the message is deleted. */
  @Column({ type: 'boolean', default: true })
  story: boolean;

  /** "Ping me" button: members pick their streamers themselves. */
  @Column({ type: 'boolean', default: true })
  bell: boolean;

  @Column({ name: 'counter_enabled', type: 'boolean', default: false })
  counterEnabled: boolean;

  @Column({ name: 'counter_channel_id', type: 'varchar', length: 32, nullable: true })
  counterChannelId: string | null;

  @Column({ name: 'counter_format', type: 'varchar', length: 80, nullable: true })
  counterFormat: string | null;

  @Column({ name: 'last_error', type: 'varchar', length: 200, nullable: true })
  lastError: string | null;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}

export interface KickGame {
  name: string;
  /** ISO time the game was first seen on this stream. */
  from: string;
}

/** The stream that is on now, or ended less than 24 hours ago. */
@Entity('kick_streams')
@Index('kick_streams_user_idx', ['userId'])
export class KickStream {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'user_id', type: 'varchar', length: 24 })
  userId: string;

  @Column({ type: 'varchar', length: 200, default: '' })
  title: string;

  @Column({ type: 'varchar', length: 120, default: '' })
  category: string;

  @Column({ name: 'thumb_url', type: 'text', nullable: true })
  thumbUrl: string | null;

  @Column({ type: 'int', default: 0 })
  viewers: number;

  @Column({ type: 'int', default: 0 })
  peak: number;

  @Column({ type: 'jsonb', default: () => "'[]'" })
  games: KickGame[];

  @Column({ name: 'started_at', type: 'timestamptz' })
  startedAt: Date;

  /** Kick says "offline": the stream counts as over only when it stays away for a few minutes. */
  @Column({ name: 'away_since', type: 'timestamptz', nullable: true })
  awaySince: Date | null;

  @Column({ name: 'ended_at', type: 'timestamptz', nullable: true })
  endedAt: Date | null;
}

/** One message per stream per server, from "live" to "ended". */
@Entity('kick_posts')
@Index('kick_posts_guild_stream_uq', ['guildId', 'streamId'], { unique: true })
export class KickPost {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @Column({ name: 'stream_id', type: 'uuid' })
  streamId: string;

  @Column({ name: 'user_id', type: 'varchar', length: 24 })
  userId: string;

  @Column({ name: 'channel_id', type: 'varchar', length: 32 })
  channelId: string;

  @Column({ name: 'message_id', type: 'varchar', length: 32, nullable: true })
  messageId: string | null;

  @Column({ type: 'boolean', default: false })
  done: boolean;

  @Column({ type: 'varchar', length: 8, default: 'card' })
  look: string;

  /** Fingerprint of what the message shows, so it is edited only when something changed. */
  @Column({ type: 'varchar', length: 400, default: '' })
  drawn: string;

  @Column({ name: 'edited_at', type: 'timestamptz', nullable: true })
  editedAt: Date | null;

  @CreateDateColumn({ name: 'posted_at', type: 'timestamptz' })
  postedAt: Date;
}

/** "Ping me": this member is mentioned every time this streamer goes live. */
@Entity('kick_bells')
export class KickBell {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @PrimaryColumn({ name: 'user_id', type: 'varchar', length: 24 })
  userId: string;

  @PrimaryColumn({ name: 'member_id', type: 'varchar', length: 32 })
  memberId: string;
}

export const KICK_ENTITIES = [KickChannel, KickLink, KickSettings, KickStream, KickPost, KickBell];
