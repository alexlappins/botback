import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, UpdateDateColumn } from 'typeorm';

@Entity('birthday_settings')
export class BirthdaySettings {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;
  /** OFF until the owner turns it on. */
  @Column({ type: 'boolean', default: false })
  enabled: boolean;
  @Column({ name: 'channel_id', type: 'varchar', length: 32, nullable: true })
  channelId: string | null;
  /** Worn for 24 hours. */
  @Column({ name: 'role_id', type: 'varchar', length: 32, nullable: true })
  roleId: string | null;
  /** Local hour of the greeting. */
  @Column({ type: 'int', default: 9 })
  hour: number;
  @Column({ type: 'varchar', length: 64, default: 'UTC' })
  tz: string;
  /** Premium: own words. */
  @Column({ type: 'varchar', length: 1000, nullable: true })
  text: string | null;
  /** Premium: XP as a present, 0 = none. */
  @Column({ name: 'xp_gift', type: 'int', default: 0 })
  xpGift: number;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}

/** Written by the member alone. The year of birth is never asked. */
@Entity('birthdays')
@Index(['guildId', 'month', 'day'])
export class Birthday {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;
  @PrimaryColumn({ name: 'user_id', type: 'varchar', length: 32 })
  userId: string;
  /** Null after the member took the date back; the row then only remembers `greetedYear`. */
  @Column({ type: 'int', nullable: true })
  day: number | null;
  @Column({ type: 'int', nullable: true })
  month: number | null;
  /** One greeting (and one present) a year, even if the date is changed. */
  @Column({ name: 'greeted_year', type: 'int', nullable: true })
  greetedYear: number | null;
  /** The role given for the day and when to take it off. */
  @Column({ name: 'role_id', type: 'varchar', length: 32, nullable: true })
  roleId: string | null;
  @Column({ name: 'role_until', type: 'timestamptz', nullable: true })
  roleUntil: Date | null;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}

export const BIRTHDAY_ENTITIES = [BirthdaySettings, Birthday];
