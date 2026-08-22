import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * One premium payment (or manual grant) — the ledger behind the admin Sales
 * view. `guild_subscriptions` only holds the CURRENT state, so it can't answer
 * "how many subscriptions were sold in March".
 *
 * Append-only. Stripe rows are keyed by invoice id, which makes the webhook
 * idempotent: a redelivered `invoice.paid` can't double-count revenue.
 */
@Entity('premium_payments')
@Index('premium_payments_created_idx', ['createdAt'])
export class PremiumPayment {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'guild_id', type: 'varchar', length: 32 })
  @Index('premium_payments_guild_idx')
  guildId: string;

  /** Snapshot — the bot may be kicked from the guild later. */
  @Column({ name: 'guild_name', type: 'varchar', length: 256, nullable: true })
  guildName: string | null;

  /** 'stripe' — real money; 'manual' — an owner grant (amount 0). */
  @Column({ type: 'varchar', length: 16, default: 'stripe' })
  provider: string;

  /** Stripe invoice id; unique so redelivered webhooks are ignored. */
  @Column({ name: 'external_id', type: 'varchar', length: 128, nullable: true, unique: true })
  externalId: string | null;

  /** Paid amount in CENTS, like every other price in the project. */
  @Column({ type: 'int', default: 0 })
  amount: number;

  @Column({ type: 'varchar', length: 8, default: 'USD' })
  currency: string;

  /** What this payment bought — the period it covers. */
  @Column({ name: 'period_end', type: 'timestamptz', nullable: true })
  periodEnd: Date | null;

  /** 'checkout' (first payment) | 'renewal' | 'grant'. */
  @Column({ type: 'varchar', length: 16, default: 'renewal' })
  kind: string;

  /** Who granted it, for manual rows. */
  @Column({ name: 'admin_name', type: 'varchar', length: 128, nullable: true })
  adminName: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
