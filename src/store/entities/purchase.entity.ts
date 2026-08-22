import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

export type PurchaseStatus = 'paid' | 'refunded';

@Entity('purchases')
export class Purchase {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'user_id', type: 'varchar', length: 64 })
  userId: string;

  @Column({ name: 'template_id', type: 'uuid' })
  templateId: string;

  @Column({ name: 'provider', type: 'varchar', length: 32, default: 'internal' })
  provider: string;

  @Column({ name: 'external_payment_id', type: 'varchar', length: 128, nullable: true, unique: true })
  externalPaymentId: string | null;

  /** Paid amount in CENTS (same unit as product prices — shop TZ §3). */
  @Column({ type: 'int', default: 0 })
  amount: number;

  @Column({ type: 'varchar', length: 8, default: 'USD' })
  currency: string;

  @Column({ type: 'varchar', length: 16, default: 'paid' })
  status: PurchaseStatus;

  /** Store product row this purchase came from (nullable for legacy rows). */
  @Column({ name: 'product_id', type: 'uuid', nullable: true })
  productId: string | null;

  /** Promo code used at checkout, if any (ТЗ этап 5). */
  @Column({ name: 'promo_code', type: 'varchar', length: 64, nullable: true })
  promoCode: string | null;

  /** Discount applied in CENTS — `amount` is what was actually charged. */
  @Column({ name: 'discount_amount', type: 'int', default: 0 })
  discountAmount: number;

  /** Flagged by support as problematic (ТЗ: отметить проблемным). */
  @Column({ type: 'boolean', default: false })
  flagged: boolean;

  @Column({ name: 'flag_reason', type: 'text', nullable: true })
  flagReason: string | null;

  /**
   * Template version bought (dev panel stage 4). Editing a published template
   * must never change what an existing buyer receives, so the install flow
   * deploys THIS version, not whatever the template looks like today.
   */
  @Column({ name: 'template_version_id', type: 'uuid', nullable: true })
  templateVersionId: string | null;

  /** Set after the purchased server is successfully deployed (TZ-2). */
  @Column({ name: 'deployed_guild_id', type: 'varchar', length: 32, nullable: true })
  deployedGuildId: string | null;

  @Column({ name: 'deployed_at', type: 'timestamptz', nullable: true })
  deployedAt: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}

