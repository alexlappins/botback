import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/**
 * The 30-day Premium gift that comes with a store template (Mike, 22.12.2026).
 * One row per guild, ever: a guild gets the gift once. The Premium itself
 * lives in guild_subscriptions (provider 'trial'); this row only remembers
 * the gift and which of the three messages were already sent.
 */
@Entity('premium_trials')
export class PremiumTrial {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @Column({ name: 'template_id', type: 'varchar', length: 64, nullable: true })
  templateId: string | null;

  /** Discord user who installed the template (the only one the bot may DM, and only with dmOptIn). */
  @Column({ name: 'owner_id', type: 'varchar', length: 32, nullable: true })
  ownerId: string | null;

  /** "Remind me in DMs" ticked on the install page. Off by default (Discord Developer Policy). */
  @Column({ name: 'dm_opt_in', type: 'boolean', default: false })
  dmOptIn: boolean;

  @Column({ name: 'started_at', type: 'timestamptz' })
  startedAt: Date;

  @Column({ name: 'ends_at', type: 'timestamptz' })
  endsAt: Date;

  @Column({ name: 'welcome_sent_at', type: 'timestamptz', nullable: true })
  welcomeSentAt: Date | null;

  @Column({ name: 'warn_sent_at', type: 'timestamptz', nullable: true })
  warnSentAt: Date | null;

  @Column({ name: 'end_sent_at', type: 'timestamptz', nullable: true })
  endSentAt: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
