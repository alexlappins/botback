import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export type DiscountType = 'percent' | 'amount';

/**
 * Shop promo code (ТЗ этап 5).
 *
 * Discounts are applied to the dynamic `price_data` we already build for
 * checkout — no Stripe Coupon objects, for the same reason we don't create
 * Stripe Products: the DB stays the single source of truth for pricing.
 */
@Entity('promo_codes')
export class PromoCode {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Stored upper-cased; lookups normalise the input the same way. */
  @Column({ type: 'varchar', length: 64, unique: true })
  @Index('promo_codes_code_idx')
  code: string;

  @Column({ name: 'discount_type', type: 'varchar', length: 8, default: 'percent' })
  discountType: DiscountType;

  /** Percent (1–100) or a flat amount in CENTS, depending on discountType. */
  @Column({ name: 'discount_value', type: 'int' })
  discountValue: number;

  /** NULL = unlimited. */
  @Column({ name: 'max_uses', type: 'int', nullable: true })
  maxUses: number | null;

  @Column({ name: 'used_count', type: 'int', default: 0 })
  usedCount: number;

  @Column({ name: 'expires_at', type: 'timestamptz', nullable: true })
  expiresAt: Date | null;

  /** NULL = valid across the whole shop; otherwise one product only. */
  @Column({ name: 'product_id', type: 'uuid', nullable: true })
  productId: string | null;

  @Column({ type: 'boolean', default: true })
  active: boolean;

  @Column({ name: 'created_by', type: 'varchar', length: 32, nullable: true })
  createdBy: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
