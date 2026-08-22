import { Controller, Get, Header, Query, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MoreThanOrEqual, Repository } from 'typeorm';

import { AdminGuard } from '../auth/admin.guard';
import { SessionGuard } from '../auth/session.guard';
import { PremiumPayment } from '../premium/entities/premium-payment.entity';
import { StoreTemplate } from './entities/store-template.entity';
import { Purchase } from './entities/purchase.entity';

type Range = 'today' | 'week' | 'month' | 'all';

const RANGE_MS: Record<Exclude<Range, 'all'>, number> = {
  today: 86_400_000,
  week: 7 * 86_400_000,
  month: 30 * 86_400_000,
};

interface SaleRow {
  id: string;
  kind: 'shop' | 'premium';
  at: string;
  /** Product name, or the guild that bought premium. */
  title: string;
  subtitle: string | null;
  amount: number;
  currency: string;
  status: string;
  provider: string;
}

/**
 * One place answering "what sold, when, and how much" for both revenue
 * streams: shop products (one-off payments) and premium subscriptions.
 *
 * Shop data comes from `purchases`, premium from the `premium_payments`
 * ledger — `guild_subscriptions` alone can't answer historical questions
 * because it only stores the current state of each guild.
 */
@Controller('api/admin/sales')
@UseGuards(SessionGuard, AdminGuard)
export class AdminSalesController {
  constructor(
    @InjectRepository(Purchase)
    private readonly purchaseRepo: Repository<Purchase>,
    @InjectRepository(StoreTemplate)
    private readonly storeTemplateRepo: Repository<StoreTemplate>,
    @InjectRepository(PremiumPayment)
    private readonly paymentRepo: Repository<PremiumPayment>,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async summary(@Query('range') rangeRaw?: string) {
    const range: Range = (['today', 'week', 'month', 'all'] as const).includes(rangeRaw as Range)
      ? (rangeRaw as Range)
      : 'month';
    const since = range === 'all' ? null : new Date(Date.now() - RANGE_MS[range]);
    const where = since ? { createdAt: MoreThanOrEqual(since) } : {};

    const [purchases, payments] = await Promise.all([
      this.purchaseRepo.find({ where, order: { createdAt: 'DESC' } }),
      this.paymentRepo.find({ where, order: { createdAt: 'DESC' } }),
    ]);

    // Product names in one query instead of one per row.
    const templateIds = [...new Set(purchases.map((p) => p.templateId))];
    const products = templateIds.length
      ? await this.storeTemplateRepo.find({
          where: templateIds.map((templateId) => ({ templateId })),
          relations: { template: true },
        })
      : [];
    const nameByTemplate = new Map(
      products.map((st) => [st.templateId, st.name ?? st.template?.name ?? 'Untitled']),
    );

    // Refunds must not inflate revenue, but stay visible in the list.
    const paidPurchases = purchases.filter((p) => p.status === 'paid');
    const paidPremium = payments.filter((p) => p.provider === 'stripe');

    const rows: SaleRow[] = [
      ...purchases.map((p) => ({
        id: p.id,
        kind: 'shop' as const,
        at: p.createdAt.toISOString(),
        title: nameByTemplate.get(p.templateId) ?? 'Removed product',
        subtitle: p.userId,
        amount: p.amount,
        currency: p.currency,
        status: p.status,
        provider: p.provider,
      })),
      ...payments.map((p) => ({
        id: p.id,
        kind: 'premium' as const,
        at: p.createdAt.toISOString(),
        title: p.guildName ?? p.guildId,
        subtitle:
          p.provider === 'manual'
            ? `granted by ${p.adminName ?? 'admin'}`
            : p.kind === 'checkout'
              ? 'new subscription'
              : 'renewal',
        amount: p.amount,
        currency: p.currency,
        status: p.provider === 'manual' ? 'granted' : 'paid',
        provider: p.provider,
      })),
    ].sort((a, b) => b.at.localeCompare(a.at));

    return {
      range,
      shop: {
        count: paidPurchases.length,
        refunded: purchases.length - paidPurchases.length,
        revenue: sum(paidPurchases.map((p) => p.amount)),
        // Units sold per product — "what sells" at a glance.
        byProduct: topProducts(paidPurchases, nameByTemplate),
      },
      premium: {
        count: paidPremium.length,
        newCount: paidPremium.filter((p) => p.kind === 'checkout').length,
        renewalCount: paidPremium.filter((p) => p.kind === 'renewal').length,
        grantedCount: payments.length - paidPremium.length,
        revenue: sum(paidPremium.map((p) => p.amount)),
      },
      currency: purchases[0]?.currency ?? payments[0]?.currency ?? 'USD',
      total: sum([...paidPurchases, ...paidPremium].map((r) => r.amount)),
      rows: rows.slice(0, 300),
    };
  }
}

function sum(values: number[]): number {
  return values.reduce((acc, v) => acc + v, 0);
}

function topProducts(
  purchases: Purchase[],
  names: Map<string, string>,
): { name: string; count: number; revenue: number }[] {
  const acc = new Map<string, { name: string; count: number; revenue: number }>();
  for (const p of purchases) {
    const name = names.get(p.templateId) ?? 'Removed product';
    const row = acc.get(name) ?? { name, count: 0, revenue: 0 };
    row.count += 1;
    row.revenue += p.amount;
    acc.set(name, row);
  }
  return [...acc.values()].sort((a, b) => b.count - a.count);
}
