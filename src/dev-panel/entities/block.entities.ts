import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/**
 * A blocked guild: the bot leaves it and refuses to be re-invited
 * (ТЗ §4 — «заблокировать сервер»). Kept as a row rather than just leaving,
 * otherwise a re-invite silently undoes the block.
 */
@Entity('blocked_guilds')
export class BlockedGuild {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @Column({ name: 'guild_name', type: 'varchar', length: 256, nullable: true })
  guildName: string | null;

  @Column({ type: 'text', nullable: true })
  reason: string | null;

  @Column({ name: 'blocked_by', type: 'varchar', length: 32 })
  blockedBy: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}

/** Blacklisted user — denied dashboard access (ТЗ §4 «пользователи»). */
@Entity('blocked_users')
export class BlockedUser {
  @PrimaryColumn({ name: 'user_id', type: 'varchar', length: 32 })
  userId: string;

  @Column({ name: 'user_tag', type: 'varchar', length: 128, nullable: true })
  userTag: string | null;

  @Column({ type: 'text', nullable: true })
  reason: string | null;

  @Column({ name: 'blocked_by', type: 'varchar', length: 32 })
  blockedBy: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
