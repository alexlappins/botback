import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** A YouTube channel at least one server follows. Statistics are refreshed all the time and never kept as history. */
@Entity('youtube_channels')
export class YouTubeChannel {
  @PrimaryColumn({ name: 'channel_id', type: 'varchar', length: 32 })
  channelId: string;

  @Column({ type: 'varchar', length: 120, default: '' })
  title: string;

  /** "@name", or empty. */
  @Column({ type: 'varchar', length: 64, default: '' })
  handle: string;

  @Column({ name: 'avatar_url', type: 'text', nullable: true })
  avatarUrl: string | null;

  /** As returned by YouTube (rounded by YouTube); null when the channel hides it. */
  @Column({ type: 'bigint', nullable: true })
  subscribers: string | null;

  /** Push subscription at Google's hub is valid until this moment. */
  @Column({ name: 'lease_until', type: 'timestamptz', nullable: true })
  leaseUntil: Date | null;

  @Column({ name: 'checked_at', type: 'timestamptz', nullable: true })
  checkedAt: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}

/** YouTube channel ↔ Discord server. */
@Entity('youtube_links')
@Index('youtube_links_guild_channel_uq', ['guildId', 'channelId'], { unique: true })
export class YouTubeLink {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @Column({ name: 'channel_id', type: 'varchar', length: 32 })
  channelId: string;

  /** Nothing published or started before this moment is posted. */
  @Column({ type: 'timestamptz' })
  since: Date;

  /** Own Discord channel for this creator; null = the server's common one. */
  @Column({ name: 'discord_channel_id', type: 'varchar', length: 32, nullable: true })
  discordChannelId: string | null;

  /** Highest subscriber milestone already passed. */
  @Column({ name: 'sub_milestone', type: 'bigint', default: 0 })
  subMilestone: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}

@Entity('youtube_settings')
export class YouTubeSettings {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @Column({ type: 'boolean', default: true })
  enabled: boolean;

  @Column({ name: 'channel_id', type: 'varchar', length: 32, nullable: true })
  channelId: string | null;

  /** null = same channel as videos. */
  @Column({ name: 'live_channel_id', type: 'varchar', length: 32, nullable: true })
  liveChannelId: string | null;

  /** none | here | everyone | role */
  @Column({ type: 'varchar', length: 10, default: 'none' })
  ping: string;

  @Column({ name: 'ping_role_id', type: 'varchar', length: 32, nullable: true })
  pingRoleId: string | null;

  // What to post
  @Column({ type: 'boolean', default: true })
  videos: boolean;

  @Column({ type: 'boolean', default: false })
  shorts: boolean;

  @Column({ type: 'boolean', default: true })
  streams: boolean;

  @Column({ type: 'boolean', default: true })
  premieres: boolean;

  /** Announce scheduled streams and premieres, with the bell button. */
  @Column({ type: 'boolean', default: true })
  upcoming: boolean;

  @Column({ name: 'video_template', type: 'text', nullable: true })
  videoTemplate: string | null;

  @Column({ name: 'live_template', type: 'text', nullable: true })
  liveTemplate: string | null;

  /** card | text */
  @Column({ type: 'varchar', length: 8, default: 'card' })
  look: string;

  @Column({ type: 'boolean', default: true })
  pulse: boolean;

  /** Premium */
  @Column({ type: 'boolean', default: true })
  milestones: boolean;

  /** Premium: a Discord server event for every scheduled stream. */
  @Column({ type: 'boolean', default: false })
  events: boolean;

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

export type YtKind = 'video' | 'short' | 'stream' | 'premiere';
export type YtState = 'upcoming' | 'live' | 'done';

/** What we know about a video right now. Deleted after 30 days (YouTube's storage rule for public data). */
@Entity('youtube_videos')
@Index('youtube_videos_state_idx', ['state', 'startsAt'])
export class YouTubeVideo {
  @PrimaryColumn({ name: 'video_id', type: 'varchar', length: 20 })
  videoId: string;

  @Column({ name: 'channel_id', type: 'varchar', length: 32 })
  channelId: string;

  @Column({ type: 'varchar', length: 10 })
  kind: YtKind;

  @Column({ type: 'varchar', length: 10 })
  state: YtState;

  @Column({ type: 'text', default: '' })
  title: string;

  @Column({ name: 'thumb_url', type: 'text', nullable: true })
  thumbUrl: string | null;

  @Column({ type: 'int', default: 0 })
  duration: number;

  @Column({ name: 'published_at', type: 'timestamptz' })
  publishedAt: Date;

  /** Scheduled start while upcoming, real start afterwards. */
  @Column({ name: 'starts_at', type: 'timestamptz', nullable: true })
  startsAt: Date | null;

  @Column({ name: 'ended_at', type: 'timestamptz', nullable: true })
  endedAt: Date | null;

  @Column({ type: 'bigint', default: 0 })
  views: string;

  /** null = hidden by the creator. */
  @Column({ type: 'bigint', nullable: true })
  likes: string | null;

  @Column({ type: 'bigint', nullable: true })
  comments: string | null;

  /** Watching now (live only). */
  @Column({ type: 'int', default: 0 })
  viewers: number;

  @Column({ name: 'checked_at', type: 'timestamptz' })
  checkedAt: Date;
}

/** One message per video per server. A stream keeps the same row from "scheduled" to "ended". */
@Entity('youtube_posts')
@Index('youtube_posts_guild_video_uq', ['guildId', 'videoId'], { unique: true })
export class YouTubePost {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @Column({ name: 'video_id', type: 'varchar', length: 20 })
  videoId: string;

  /** YouTube channel the video belongs to. */
  @Column({ name: 'source_id', type: 'varchar', length: 32 })
  sourceId: string;

  /** Discord channel the message is in. */
  @Column({ name: 'channel_id', type: 'varchar', length: 32 })
  channelId: string;

  @Column({ name: 'message_id', type: 'varchar', length: 32, nullable: true })
  messageId: string | null;

  @Column({ type: 'varchar', length: 10 })
  state: YtState;

  @Column({ type: 'varchar', length: 8, default: 'card' })
  look: string;

  /** Fingerprint of what the message shows, so it is edited only when something changed. */
  @Column({ type: 'varchar', length: 400, default: '' })
  drawn: string;

  @Column({ type: 'bigint', default: 0 })
  milestone: string;

  /** Discord server event made for a scheduled stream. */
  @Column({ name: 'event_id', type: 'varchar', length: 32, nullable: true })
  eventId: string | null;

  @Column({ name: 'edited_at', type: 'timestamptz', nullable: true })
  editedAt: Date | null;

  @CreateDateColumn({ name: 'posted_at', type: 'timestamptz' })
  postedAt: Date;
}

/** "Remind me" bell: this member is mentioned when the stream starts. */
@Entity('youtube_bells')
export class YouTubeBell {
  @PrimaryColumn({ name: 'post_id', type: 'uuid' })
  postId: string;

  @PrimaryColumn({ name: 'user_id', type: 'varchar', length: 32 })
  userId: string;
}

export const YOUTUBE_ENTITIES = [YouTubeChannel, YouTubeLink, YouTubeSettings, YouTubeVideo, YouTubePost, YouTubeBell];
