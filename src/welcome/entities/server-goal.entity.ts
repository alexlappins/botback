import { Column, CreateDateColumn, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

export type ServerGoalType = 'members' | 'boosts';
export type WelcomeCardStyle = 'auto' | 'ticket' | 'classic';

/**
 * Per-guild community goal shown on the welcome ticket ("road to 250"),
 * plus the few ticket options that belong to the owner. One row per guild.
 */
@Entity('server_goals')
export class ServerGoal {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  /** Goal progress is drawn on the ticket only when enabled and target > 0. */
  @Column({ type: 'boolean', default: false })
  enabled: boolean;

  @Column({ type: 'varchar', length: 16, default: 'members' })
  type: ServerGoalType;

  @Column({ type: 'int', default: 0 })
  target: number;

  /** Optional custom caption instead of "road to N". */
  @Column({ type: 'varchar', length: 40, nullable: true })
  title: string | null;

  /** When > 0 the target moves up by this much every time it is reached. */
  @Column({ name: 'auto_step', type: 'int', default: 0 })
  autoStep: number;

  /** Every N-th member gets the "lucky member" ticket; 0 turns it off. */
  @Column({ name: 'jubilee_step', type: 'int', default: 100 })
  jubileeStep: number;

  /** Last target that was celebrated with a golden ticket (so it fires once). */
  @Column({ name: 'last_reached_target', type: 'int', default: 0 })
  lastReachedTarget: number;

  @Column({ name: 'last_reached_at', type: 'timestamptz', nullable: true })
  lastReachedAt: Date | null;

  /**
   * Which welcome image to draw:
   *  auto    — ticket, unless the owner has designed a custom image
   *  ticket  — always the ticket
   *  classic — always the old configurable image
   */
  @Column({ name: 'welcome_card_style', type: 'varchar', length: 16, default: 'auto' })
  welcomeCardStyle: WelcomeCardStyle;

  /** Send the welcome ticket as a quiet looping GIF instead of a still image. */
  @Column({ type: 'boolean', default: false })
  animated: boolean;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
