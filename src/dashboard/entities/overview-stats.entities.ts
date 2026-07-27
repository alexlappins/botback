import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
  PrimaryGeneratedColumn,
} from 'typeorm';

/**
 * Which invite a member joined through (§4.1). Written by the invite tracker
 * on guildMemberAdd; retention is computed by checking who is still a member
 * 14 days after joining.
 */
@Entity('invite_attribution')
@Index('invite_attribution_guild_idx', ['guildId', 'joinedAt'])
export class InviteAttribution {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @Column({ name: 'user_id', type: 'varchar', length: 32 })
  userId: string;

  @Column({ name: 'invite_code', type: 'varchar', length: 32 })
  inviteCode: string;

  @Column({ name: 'inviter_id', type: 'varchar', length: 32, nullable: true })
  inviterId: string | null;

  @Column({ name: 'inviter_tag', type: 'varchar', length: 64, nullable: true })
  inviterTag: string | null;

  @CreateDateColumn({ name: 'joined_at' })
  joinedAt: Date;
}

/** Reaction usage counter for the "Top Emojis · This Week" tile (§4.2.1). */
@Entity('emoji_usage')
@Index('emoji_usage_guild_created_idx', ['guildId', 'createdAt'])
export class EmojiUsage {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  /** Unicode char, or the custom emoji id. */
  @Column({ name: 'emoji_key', type: 'varchar', length: 64 })
  emojiKey: string;

  @Column({ name: 'emoji_name', type: 'varchar', length: 64 })
  emojiName: string;

  @Column({ name: 'is_custom', type: 'boolean', default: false })
  isCustom: boolean;

  /** Rendered form: unicode char or <:name:id> — the UI prints it as-is. */
  @Column({ name: 'display', type: 'varchar', length: 96 })
  display: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}

/**
 * Daily message counter per guild (§1 "Messages · 7d" + the vs-previous-week
 * delta). One row per (guild, day) — cheap to increment and to aggregate.
 */
@Entity('guild_message_stats')
export class GuildMessageStat {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  /** YYYY-MM-DD (UTC). */
  @PrimaryColumn({ name: 'day', type: 'varchar', length: 10 })
  day: string;

  @Column({ type: 'int', default: 0 })
  count: number;
}
