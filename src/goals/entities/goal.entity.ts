import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export const GOAL_TYPES = ['members', 'boosts', 'messages', 'voice', 'xp', 'manual', 'tiktok'] as const;
export type GoalType = (typeof GOAL_TYPES)[number];

/**
 * A community goal of a server (Premium "Goals" feature). Several can be
 * active at once; reached ones stay in the table as history.
 */
@Entity('goals')
@Index(['guildId', 'status'])
export class Goal {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @Column({ type: 'varchar', length: 16 })
  type: GoalType;

  @Column({ type: 'varchar', length: 40 })
  name: string;

  /** Value to reach (after `baseline` is subtracted for activity types). */
  @Column({ type: 'bigint', default: 0 })
  target: string;

  /** Raw counter value when counting started; 0 = count everything that already exists. */
  @Column({ type: 'bigint', default: 0 })
  baseline: string;

  /** Size of one lap, used when the goal repeats after being reached. */
  @Column({ type: 'bigint', default: 0 })
  step: string;

  /** Current value of a manual goal. */
  @Column({ name: 'manual_value', type: 'bigint', default: 0 })
  manualValue: string;

  @Column({ name: 'deadline_at', type: 'timestamptz', nullable: true })
  deadlineAt: Date | null;

  // ── Reward ──
  @Column({ name: 'reward_multiplier', type: 'int', default: 1 })
  rewardMultiplier: number;

  @Column({ name: 'reward_days', type: 'int', default: 0 })
  rewardDays: number;

  @Column({ name: 'reward_until', type: 'timestamptz', nullable: true })
  rewardUntil: Date | null;

  @Column({ name: 'closer_role_id', type: 'varchar', length: 32, nullable: true })
  closerRoleId: string | null;

  /** Own reward in words ("12-hour stream"): shown on the cards, handed out by the owner. */
  @Column({ name: 'reward_note', type: 'varchar', length: 60, nullable: true })
  rewardNote: string | null;

  /** Activity goals: role for the N members who did the most for the goal. */
  @Column({ name: 'top_role_id', type: 'varchar', length: 32, nullable: true })
  topRoleId: string | null;

  @Column({ name: 'top_count', type: 'int', default: 3 })
  topCount: number;

  /** One-off XP given quietly to everyone who was active while the goal ran. */
  @Column({ name: 'xp_gift', type: 'int', default: 0 })
  xpGift: number;

  // ── Where it shows ──
  @Column({ name: 'channel_id', type: 'varchar', length: 32, nullable: true })
  channelId: string | null;

  @Column({ name: 'announce_milestones', type: 'boolean', default: true })
  announceMilestones: boolean;

  @Column({ name: 'announce_reached', type: 'boolean', default: true })
  announceReached: boolean;

  @Column({ name: 'board_enabled', type: 'boolean', default: false })
  boardEnabled: boolean;

  @Column({ name: 'board_message_id', type: 'varchar', length: 32, nullable: true })
  boardMessageId: string | null;

  @Column({ name: 'board_state', type: 'varchar', length: 200, nullable: true })
  boardState: string | null;

  @Column({ name: 'on_ticket', type: 'boolean', default: false })
  onTicket: boolean;

  @Column({ name: 'after_reach', type: 'varchar', length: 12, default: 'repeat' })
  afterReach: 'repeat' | 'finish';

  // ── State ──
  @Column({ type: 'varchar', length: 12, default: 'active' })
  status: 'active' | 'reached';

  @Column({ name: 'announced_50', type: 'boolean', default: false })
  announced50: boolean;

  @Column({ name: 'announced_90', type: 'boolean', default: false })
  announced90: boolean;

  @Column({ name: 'reached_at', type: 'timestamptz', nullable: true })
  reachedAt: Date | null;

  @Column({ name: 'closed_by_id', type: 'varchar', length: 32, nullable: true })
  closedById: string | null;

  @Column({ name: 'closed_by_name', type: 'varchar', length: 64, nullable: true })
  closedByName: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
