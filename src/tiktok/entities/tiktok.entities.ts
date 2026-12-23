import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * One TikTok account that authorised us. Stored once even when it is connected
 * to several servers: TikTok rotates tokens, two copies would invalidate each other.
 */
@Entity('tiktok_accounts')
export class TikTokAccount {
  @PrimaryColumn({ name: 'open_id', type: 'varchar', length: 128 })
  openId: string;

  @Column({ type: 'varchar', length: 64, default: '' })
  username: string;

  @Column({ name: 'display_name', type: 'varchar', length: 100, default: '' })
  displayName: string;

  /** Signed TikTok URL, refreshed on every check. */
  @Column({ name: 'avatar_url', type: 'text', nullable: true })
  avatarUrl: string | null;

  /** AES-256-GCM encrypted, same key as the Twitch tokens. */
  @Column({ name: 'access_token_enc', type: 'text' })
  accessTokenEnc: string;

  @Column({ name: 'refresh_token_enc', type: 'text' })
  refreshTokenEnc: string;

  @Column({ name: 'access_expires_at', type: 'timestamptz' })
  accessExpiresAt: Date;

  @Column({ type: 'text', array: true, default: () => "'{}'::text[]" })
  scopes: string[];

  /** active | revoked */
  @Column({ type: 'varchar', length: 12, default: 'active' })
  status: 'active' | 'revoked';

  @Column({ type: 'int', default: 0 })
  followers: number;

  @Column({ type: 'bigint', default: 0 })
  likes: string;

  @Column({ name: 'video_count', type: 'int', default: 0 })
  videoCount: number;

  @Column({ name: 'checked_at', type: 'timestamptz', nullable: true })
  checkedAt: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}

/** TikTok account ↔ Discord server. */
@Entity('tiktok_links')
@Index('tiktok_links_guild_open_uq', ['guildId', 'openId'], { unique: true })
export class TikTokLink {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @Column({ name: 'open_id', type: 'varchar', length: 128 })
  openId: string;

  /** Videos published before this moment are never posted. */
  @Column({ type: 'timestamptz' })
  since: Date;

  @Column({ name: 'by_invite', type: 'boolean', default: false })
  byInvite: boolean;

  /** Highest follower milestone already passed (announced or passed before connecting). */
  @Column({ name: 'follower_milestone', type: 'int', default: 0 })
  followerMilestone: number;

  @Column({ name: 'recap_at', type: 'timestamptz', nullable: true })
  recapAt: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}

@Entity('tiktok_settings')
export class TikTokSettings {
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

  /** Refresh the numbers on the posted card: 24 h on the free plan, 72 h on Premium. */
  @Column({ type: 'boolean', default: true })
  pulse: boolean;

  /** Premium: view and follower milestones. */
  @Column({ type: 'boolean', default: true })
  milestones: boolean;

  /** Premium: weekly recap card. */
  @Column({ type: 'boolean', default: false })
  recap: boolean;

  @Column({ name: 'counter_enabled', type: 'boolean', default: false })
  counterEnabled: boolean;

  @Column({ name: 'counter_channel_id', type: 'varchar', length: 32, nullable: true })
  counterChannelId: string | null;

  @Column({ name: 'counter_format', type: 'varchar', length: 80, nullable: true })
  counterFormat: string | null;

  /** Handle for LIVE posts when no account is connected. */
  @Column({ name: 'live_username', type: 'varchar', length: 32, nullable: true })
  liveUsername: string | null;

  /** null = same channel as videos. */
  @Column({ name: 'live_channel_id', type: 'varchar', length: 32, nullable: true })
  liveChannelId: string | null;

  @Column({ name: 'live_template', type: 'text', nullable: true })
  liveTemplate: string | null;

  @Column({ name: 'live_hours', type: 'int', default: 4 })
  liveHours: number;

  /** Last reason a post could not be delivered, shown on the page; null = fine. */
  @Column({ name: 'last_error', type: 'varchar', length: 200, nullable: true })
  lastError: string | null;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}

/** A video posted to a server: keeps us from posting twice and carries the live numbers. */
@Entity('tiktok_posts')
@Index('tiktok_posts_guild_video_uq', ['guildId', 'videoId'], { unique: true })
@Index('tiktok_posts_open_idx', ['openId', 'publishedAt'])
export class TikTokPost {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @Column({ name: 'open_id', type: 'varchar', length: 128 })
  openId: string;

  @Column({ name: 'video_id', type: 'varchar', length: 40 })
  videoId: string;

  @Column({ name: 'channel_id', type: 'varchar', length: 32 })
  channelId: string;

  /** null while sending, or when the message was deleted. */
  @Column({ name: 'message_id', type: 'varchar', length: 32, nullable: true })
  messageId: string | null;

  /** card | text: only cards are refreshed. */
  @Column({ type: 'varchar', length: 8, default: 'card' })
  look: string;

  @Column({ type: 'text', default: '' })
  title: string;

  @Column({ name: 'share_url', type: 'text', default: '' })
  shareUrl: string;

  @Column({ name: 'published_at', type: 'timestamptz' })
  publishedAt: Date;

  @Column({ type: 'bigint', default: 0 })
  views: string;

  /** Numbers already drawn on the card ("views/likes/comments/shares"). */
  @Column({ type: 'varchar', length: 80, default: '' })
  drawn: string;

  /** [[seconds since publishing, views], …], at most 60 points. */
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  history: [number, number][];

  @Column({ type: 'int', default: 0 })
  milestone: number;

  @Column({ name: 'edited_at', type: 'timestamptz', nullable: true })
  editedAt: Date | null;

  @CreateDateColumn({ name: 'posted_at', type: 'timestamptz' })
  postedAt: Date;
}

/** Followers per day, for "new followers this week". */
@Entity('tiktok_days')
export class TikTokDay {
  @PrimaryColumn({ name: 'open_id', type: 'varchar', length: 128 })
  openId: string;

  @PrimaryColumn({ type: 'date' })
  day: string;

  @Column({ type: 'int', default: 0 })
  followers: number;
}

/** "I'm live" posts: started by a person, ended by a person or by the timer. */
@Entity('tiktok_lives')
@Index('tiktok_lives_open_idx', ['endedAt', 'endsAt'])
export class TikTokLive {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @Column({ type: 'varchar', length: 32 })
  username: string;

  @Column({ name: 'channel_id', type: 'varchar', length: 32 })
  channelId: string;

  @Column({ name: 'message_id', type: 'varchar', length: 32, nullable: true })
  messageId: string | null;

  @Column({ name: 'started_by', type: 'varchar', length: 32 })
  startedBy: string;

  @Column({ name: 'started_at', type: 'timestamptz' })
  startedAt: Date;

  @Column({ name: 'ends_at', type: 'timestamptz' })
  endsAt: Date;

  @Column({ name: 'ended_at', type: 'timestamptz', nullable: true })
  endedAt: Date | null;
}

/** Single-use link that lets another creator connect their own TikTok to a server. */
@Entity('tiktok_invites')
export class TikTokInvite {
  @PrimaryColumn({ type: 'varchar', length: 48 })
  token: string;

  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @Column({ name: 'created_by', type: 'varchar', length: 32 })
  createdBy: string;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt: Date;

  @Column({ name: 'used_at', type: 'timestamptz', nullable: true })
  usedAt: Date | null;
}

export const TIKTOK_ENTITIES = [TikTokAccount, TikTokLink, TikTokSettings, TikTokPost, TikTokDay, TikTokLive, TikTokInvite];
