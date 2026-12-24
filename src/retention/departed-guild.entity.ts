import { Column, Entity, PrimaryColumn } from 'typeorm';

/** A server the bot is no longer on. Its data is deleted KEEP_DAYS after `leftAt`. */
@Entity('departed_guilds')
export class DepartedGuild {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @Column({ name: 'left_at', type: 'timestamptz' })
  leftAt: Date;

  @Column({ name: 'purged_at', type: 'timestamptz', nullable: true })
  purgedAt: Date | null;
}
