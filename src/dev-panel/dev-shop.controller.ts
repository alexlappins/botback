import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Client } from 'discord.js';
import { Repository } from 'typeorm';

import { SessionGuard } from '../auth/session.guard';
import { UserTemplateAccess } from '../server-templates/entities/user-template-access.entity';
import { PromoCode } from '../store/entities/promo-code.entity';
import { Purchase } from '../store/entities/purchase.entity';
import { StoreTemplate } from '../store/entities/store-template.entity';
import { PromoCodesService } from '../store/promo-codes.service';
import { StoreService } from '../store/store.service';
import { AdminAuditService } from './admin-audit.service';
import { DevGuard, RequireCapability, type DevRequest } from './dev.guard';

/** ТЗ этап 5: товары, промокоды, заказы и выручка магазина. */
@Controller('api/dev/shop')
@UseGuards(SessionGuard, DevGuard)
export class DevShopController {
  constructor(
    @InjectRepository(StoreTemplate)
    private readonly storeRepo: Repository<StoreTemplate>,
    @InjectRepository(Purchase)
    private readonly purchaseRepo: Repository<Purchase>,
    @InjectRepository(PromoCode)
    private readonly promoRepo: Repository<PromoCode>,
    @InjectRepository(UserTemplateAccess)
    private readonly accessRepo: Repository<UserTemplateAccess>,
    private readonly promoCodes: PromoCodesService,
    private readonly store: StoreService,
    private readonly audit: AdminAuditService,
    @Inject(Client) private readonly discord: Client,
  ) {}

  /** Products with the numbers that matter: revenue and conversion. */
  @Get('products')
  @Header('Cache-Control', 'no-store')
  async products() {
    const [rows, revenue] = await Promise.all([
      this.storeRepo.find({ relations: { template: true } }),
      this.purchaseRepo
        .createQueryBuilder('p')
        .select('p.product_id', 'productId')
        .addSelect("COUNT(*) FILTER (WHERE p.status = 'paid')::int", 'sales')
        .addSelect("COALESCE(SUM(p.amount) FILTER (WHERE p.status = 'paid'), 0)::int", 'revenue')
        .addSelect("COUNT(*) FILTER (WHERE p.status = 'refunded')::int", 'refunds')
        .groupBy('p.product_id')
        .getRawMany<{ productId: string; sales: number; revenue: number; refunds: number }>(),
    ]);
    const byProduct = new Map(revenue.map((r) => [r.productId, r]));

    return rows
      .map((st) => {
        const stats = byProduct.get(st.id);
        const views = st.viewCount ?? 0;
        const sales = stats?.sales ?? 0;
        return {
          id: st.id,
          templateId: st.templateId,
          templateName: st.template?.name ?? null,
          slug: st.slug,
          name: st.name ?? st.template?.name ?? 'Untitled',
          status: st.status,
          price: st.price,
          oldPrice: st.oldPrice,
          currency: st.currency,
          category: st.category,
          tags: st.tags ?? [],
          coverImageUrl: st.coverImageUrl,
          views,
          sales,
          refunds: stats?.refunds ?? 0,
          revenue: stats?.revenue ?? 0,
          // Zero views means "unknown", not "0% conversion" — don't imply data.
          conversion: views > 0 ? Math.round((sales / views) * 1000) / 10 : null,
          updatedAt: st.updatedAt,
        };
      })
      .sort((a, b) => b.revenue - a.revenue);
  }

  /** Revenue block: totals, average order value and top products. */
  @Get('revenue')
  @Header('Cache-Control', 'no-store')
  @RequireCapability('finances')
  async revenue(@Query('days') daysRaw?: string) {
    const days = Math.min(Math.max(Number(daysRaw) || 30, 1), 365);
    const since = new Date(Date.now() - days * 86_400_000);

    const paid = await this.purchaseRepo
      .createQueryBuilder('p')
      .where("p.status = 'paid'")
      .andWhere('p.created_at >= :since', { since })
      .getMany();

    const daily = new Map<string, { revenue: number; orders: number }>();
    for (const p of paid) {
      const day = p.createdAt.toISOString().slice(0, 10);
      const row = daily.get(day) ?? { revenue: 0, orders: 0 };
      row.revenue += p.amount;
      row.orders += 1;
      daily.set(day, row);
    }

    const total = paid.reduce((acc, p) => acc + p.amount, 0);
    const series = Array.from({ length: days }, (_, i) => {
      const day = new Date(Date.now() - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10);
      return { day, ...(daily.get(day) ?? { revenue: 0, orders: 0 }) };
    });

    return {
      days,
      total,
      orders: paid.length,
      // Average order value — the number that tells you whether discounts hurt.
      averageOrder: paid.length ? Math.round(total / paid.length) : 0,
      discountGiven: paid.reduce((acc, p) => acc + (p.discountAmount ?? 0), 0),
      currency: paid[0]?.currency ?? 'USD',
      series,
    };
  }

  // ── Orders ───────────────────────────────────────────────

  @Get('orders')
  @Header('Cache-Control', 'no-store')
  async orders(@Query('status') status?: string, @Query('q') q?: string) {
    const purchases = await this.purchaseRepo.find({ order: { createdAt: 'DESC' }, take: 500 });
    const products = await this.storeRepo.find({ relations: { template: true } });
    const nameById = new Map(
      products.map((p) => [p.id, p.name ?? p.template?.name ?? 'Untitled']),
    );
    const query = q?.trim().toLowerCase();

    return purchases
      .map((p) => ({
        id: p.id,
        buyerId: p.userId,
        buyerTag: this.discord.users.cache.get(p.userId)?.tag ?? null,
        productId: p.productId,
        productName: p.productId ? (nameById.get(p.productId) ?? 'Removed product') : 'Removed product',
        amount: p.amount,
        discountAmount: p.discountAmount ?? 0,
        promoCode: p.promoCode,
        currency: p.currency,
        status: p.status,
        flagged: p.flagged ?? false,
        flagReason: p.flagReason,
        provider: p.provider,
        // Delivery is separate from payment: paid but never deployed is the
        // state support actually needs to spot.
        delivered: Boolean(p.deployedGuildId),
        deployedGuildId: p.deployedGuildId,
        deployedAt: p.deployedAt,
        createdAt: p.createdAt,
      }))
      .filter((o) => {
        if (status === 'flagged' && !o.flagged) return false;
        if (status === 'undelivered' && (o.delivered || o.status !== 'paid')) return false;
        if (status && !['flagged', 'undelivered'].includes(status) && o.status !== status) return false;
        if (query) {
          const hay = `${o.productName} ${o.buyerId} ${o.buyerTag ?? ''} ${o.promoCode ?? ''}`.toLowerCase();
          if (!hay.includes(query)) return false;
        }
        return true;
      });
  }

  /** Re-grant template access when a delivery went wrong (ТЗ: повторно выдать). */
  @Post('orders/:id/redeliver')
  @RequireCapability('write')
  async redeliver(@Req() req: DevRequest, @Param('id') id: string) {
    const purchase = await this.purchaseRepo.findOne({ where: { id } });
    if (!purchase) throw new NotFoundException('Order not found');
    if (purchase.status !== 'paid') throw new BadRequestException('Only paid orders can be re-delivered');

    const existing = await this.accessRepo.findOne({
      where: { userId: purchase.userId, templateId: purchase.templateId },
    });
    if (!existing) {
      await this.accessRepo.save(
        this.accessRepo.create({ userId: purchase.userId, templateId: purchase.templateId }),
      );
    }
    await this.audit.record(req, {
      action: 'shop.order_redelivered',
      objectType: 'purchase',
      objectId: id,
      after: { userId: purchase.userId, templateId: purchase.templateId, alreadyHadAccess: Boolean(existing) },
    });
    return { ok: true, grantedNow: !existing };
  }

  @Post('orders/:id/flag')
  @RequireCapability('write')
  async flag(@Req() req: DevRequest, @Param('id') id: string, @Body() body: { reason?: string; flagged?: boolean }) {
    const purchase = await this.purchaseRepo.findOne({ where: { id } });
    if (!purchase) throw new NotFoundException('Order not found');
    const flagged = body?.flagged ?? true;
    purchase.flagged = flagged;
    purchase.flagReason = flagged ? (body?.reason?.slice(0, 500) ?? null) : null;
    await this.purchaseRepo.save(purchase);
    await this.audit.record(req, {
      action: flagged ? 'shop.order_flagged' : 'shop.order_unflagged',
      objectType: 'purchase',
      objectId: id,
      after: { reason: purchase.flagReason },
    });
    return { ok: true };
  }

  @Post('orders/:id/refund')
  @RequireCapability('finances')
  async refund(@Req() req: DevRequest, @Param('id') id: string) {
    const result = await this.store.refundPurchase(id);
    await this.audit.record(req, {
      action: 'shop.order_refunded',
      objectType: 'purchase',
      objectId: id,
    });
    return result;
  }

  // ── Promo codes ──────────────────────────────────────────

  @Get('promo-codes')
  @Header('Cache-Control', 'no-store')
  async promos() {
    const [codes, products] = await Promise.all([this.promoCodes.list(), this.storeRepo.find()]);
    const nameById = new Map(products.map((p) => [p.id, p.name ?? 'Untitled']));
    return codes.map((c) => ({
      id: c.id,
      code: c.code,
      discountType: c.discountType,
      discountValue: c.discountValue,
      maxUses: c.maxUses,
      usedCount: c.usedCount,
      expiresAt: c.expiresAt,
      productId: c.productId,
      productName: c.productId ? (nameById.get(c.productId) ?? 'Removed product') : null,
      active: c.active,
      // Expired or exhausted codes are still "active" in the DB — the UI needs
      // to know they are dead without recomputing the rules.
      usable:
        c.active &&
        (!c.expiresAt || c.expiresAt.getTime() > Date.now()) &&
        (c.maxUses == null || c.usedCount < c.maxUses),
      createdAt: c.createdAt,
    }));
  }

  @Post('promo-codes')
  @RequireCapability('write')
  async upsertPromo(
    @Req() req: DevRequest,
    @Body()
    body: {
      id?: string;
      code?: string;
      discountType?: string;
      discountValue?: number;
      maxUses?: number | null;
      expiresAt?: string | null;
      productId?: string | null;
      active?: boolean;
    },
  ) {
    if (!body?.code) throw new BadRequestException('code required');
    const before = body.id ? await this.promoRepo.findOne({ where: { id: body.id } }) : null;
    const saved = await this.promoCodes.upsert({
      id: body.id,
      code: body.code,
      discountType: body.discountType ?? 'percent',
      discountValue: Number(body.discountValue) || 0,
      maxUses: body.maxUses ?? null,
      expiresAt: body.expiresAt ?? null,
      productId: body.productId ?? null,
      active: body.active,
      createdBy: req.devUser!.discordId,
    });
    await this.audit.record(req, {
      action: before ? 'shop.promo_updated' : 'shop.promo_created',
      objectType: 'promo_code',
      objectId: saved.id,
      objectLabel: saved.code,
      before: before ? { discountValue: before.discountValue, active: before.active } : null,
      after: { discountType: saved.discountType, discountValue: saved.discountValue, active: saved.active },
    });
    return saved;
  }

  @Delete('promo-codes/:id')
  @RequireCapability('write')
  async removePromo(@Req() req: DevRequest, @Param('id') id: string) {
    const before = await this.promoRepo.findOne({ where: { id } });
    await this.promoCodes.remove(id);
    await this.audit.record(req, {
      action: 'shop.promo_deleted',
      objectType: 'promo_code',
      objectId: id,
      objectLabel: before?.code ?? null,
    });
    return { ok: true };
  }
}
