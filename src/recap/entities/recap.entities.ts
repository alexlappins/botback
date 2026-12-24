import { Column, Entity, Index, PrimaryColumn, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

@Entity('recap_settings')
export class RecapSettings {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;
  /** OFF until the owner turns it on. */
  @Column({ type: 'boolean', default: false })
  enabled: boolean;
  @Column({ name: 'channel_id', type: 'varchar', length: 32, nullable: true })
  channelId: string | null;
  @Column({ type: 'varchar', length: 64, default: 'UTC' })
  tz: string;
  /** 0 = Sunday … 6. Premium; without it the recap goes out on Monday at 10. */
  @Column({ type: 'int', default: 1 })
  weekday: number;
  @Column({ type: 'int', default: 10 })
  hour: number;
  /** Local date (YYYY-MM-DD) of the last recap, sent or skipped as empty. */
  @Column({ name: 'last_on', type: 'varchar', length: 10, nullable: true })
  lastOn: string | null;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}

/** One Twitch stream of a followed channel. Written by us from "online" / "offline"; kept for 60 days. */
@Entity('twitch_sessions')
@Index(['guildId', 'startedAt'])
@Index(['subId', 'endedAt'])
export class TwitchSession {
  @PrimaryGeneratedColumn('uuid')
  id: string;
  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;
  /** StreamSubscription.id */
  @Column({ name: 'sub_id', type: 'varchar', length: 40 })
  subId: string;
  @Column({ name: 'started_at', type: 'timestamptz' })
  startedAt: Date;
  /** Null while the stream is on. */
  @Column({ name: 'ended_at', type: 'timestamptz', nullable: true })
  endedAt: Date | null;
}

export const RECAP_ENTITIES = [RecapSettings, TwitchSession];
