import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { PromoCode } from './entities/promo-code.entity';

export interface PromoApplication {
  promo: PromoCode;
  /** Discount in CENTS, already clamped to the product price. */
  discount: number;
  finalPrice: number;
}

@Injectable()
export class PromoCodesService {
  private readonly logger = new Logger(PromoCodesService.name);

  constructor(
    @InjectRepository(PromoCode)
    private readonly repo: Repository<PromoCode>,
  ) {}

  normalise(code: string): string {
    return code.trim().toUpperCase();
  }

  /**
   * Validate a code against a specific product and price.
   * Throws with a human-readable reason — the checkout UI shows it verbatim.
   */
  async apply(rawCode: string, productId: string, price: number): Promise<PromoApplication> {
    const code = this.normalise(rawCode);
    const promo = await this.repo.findOne({ where: { code } });
    if (!promo || !promo.active) throw new BadRequestException('Promo code not found');
    if (promo.expiresAt && promo.expiresAt.getTime() < Date.now()) {
      throw new BadRequestException('Promo code has expired');
    }
    if (promo.maxUses != null && promo.usedCount >= promo.maxUses) {
      throw new BadRequestException('Promo code has reached its usage limit');
    }
    if (promo.productId && promo.productId !== productId) {
      throw new BadRequestException('Promo code does not apply to this product');
    }

    const raw =
      promo.discountType === 'percent'
        ? Math.round((price * promo.discountValue) / 100)
        : promo.discountValue;
    // Never below zero, and never a free order by accident: Stripe rejects a
    // zero unit_amount in payment mode, so leave at least one cent.
    const discount = Math.max(0, Math.min(raw, price - 1));
    return { promo, discount, finalPrice: price - discount };
  }

  /**
   * Count a successful use. Atomic increment guarded by the limit, so two
   * simultaneous checkouts cannot both take the last remaining use.
   */
  async consume(code: string): Promise<void> {
    const normalised = this.normalise(code);
    await this.repo.query(
      `UPDATE promo_codes
         SET used_count = used_count + 1, updated_at = NOW()
       WHERE code = $1 AND (max_uses IS NULL OR used_count < max_uses)`,
      [normalised],
    );
  }

  list(): Promise<PromoCode[]> {
    return this.repo.find({ order: { createdAt: 'DESC' } });
  }

  async upsert(input: {
    id?: string;
    code: string;
    discountType: string;
    discountValue: number;
    maxUses?: number | null;
    expiresAt?: string | null;
    productId?: string | null;
    active?: boolean;
    createdBy?: string;
  }): Promise<PromoCode> {
    const code = this.normalise(input.code);
    if (!/^[A-Z0-9_-]{3,64}$/.test(code)) {
      throw new BadRequestException('Code must be 3-64 chars: A-Z, 0-9, _ or -');
    }
    if (!['percent', 'amount'].includes(input.discountType)) {
      throw new BadRequestException('discountType must be percent or amount');
    }
    if (input.discountType === 'percent' && (input.discountValue < 1 || input.discountValue > 100)) {
      throw new BadRequestException('Percent discount must be between 1 and 100');
    }
    if (input.discountType === 'amount' && input.discountValue < 1) {
      throw new BadRequestException('Amount discount must be at least 1 cent');
    }

    const existing = input.id
      ? await this.repo.findOne({ where: { id: input.id } })
      : await this.repo.findOne({ where: { code } });

    const row = existing ?? this.repo.create({ code, usedCount: 0, createdBy: input.createdBy ?? null });
    row.code = code;
    row.discountType = input.discountType as 'percent' | 'amount';
    row.discountValue = input.discountValue;
    row.maxUses = input.maxUses ?? null;
    row.expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
    row.productId = input.productId ?? null;
    if (input.active !== undefined) row.active = input.active;
    return this.repo.save(row);
  }

  async remove(id: string): Promise<void> {
    await this.repo.delete({ id });
  }
}
