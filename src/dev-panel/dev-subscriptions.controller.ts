import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Inject,
  NotFoundException,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Client } from 'discord.js';
import { Repository } from 'typeorm';

import { SessionGuard } from '../auth/session.guard';
import { GuildSubscription } from '../premium/entities/guild-subscription.entity';
import { PremiumService } from '../premium/premium.service';
import { StripeService } from '../premium/stripe.service';
import { AdminAuditService } from './admin-audit.service';
import { DevGuard, RequireCapability, type DevRequest } from './dev.guard';
import { BotEvent } from './entities/bot-event.entity';

/** A disagreement between our database and Stripe. */
type DriftKind =
  | 'paid_but_inactive'
  | 'active_but_cancelled'
  | 'period_mismatch'
  | 'missing_locally'
  | 'no_external_id';

interface Drift {
  kind: DriftKind;
  severity: 'critical' | 'warning';
  guildId: string | null;
  guildName: string | null;
  subscriptionId: string | null;
  stripeStatus: string | null;
  localActive: boolean | null;
  localUntil: string | null;
  stripeUntil: string | null;
  explanation: string;
}

/** ТЗ этап 3: подписки, ручная пересинхронизация и экран «Проблемы». */
@Controller('api/dev/subscriptions')
@UseGuards(SessionGuard, DevGuard)
export class DevSubscriptionsController {
  constructor(
    @InjectRepository(GuildSubscription)
    private readonly subRepo: Repository<GuildSubscription>,
    @InjectRepository(BotEvent)
    private readonly eventRepo: Repository<BotEvent>,
    private readonly premium: PremiumService,
    private readonly stripe: StripeService,
    private readonly audit: AdminAuditService,
    @Inject(Client) private readonly discord: Client,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async list() {
    const rows = await this.subRepo.find({ order: { updatedAt: 'DESC' } });
    const now = Date.now();
    return rows.map((r) => {
      const expired = Boolean(r.currentPeriodEnd && r.currentPeriodEnd.getTime() <= now);
      return {
        guildId: r.guildId,
        guildName: this.discord.guilds.cache.get(r.guildId)?.name ?? null,
        botPresent: this.discord.guilds.cache.has(r.guildId),
        plan: r.plan,
        source: r.provider === 'stripe' ? 'stripe' : 'manual',
        externalId: r.externalId,
        // Three states, not two: "cancelled" and "expired" need different work.
        state: r.active && !expired ? 'active' : expired ? 'expired' : 'cancelled',
        until: r.currentPeriodEnd?.toISOString() ?? null,
        since: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      };
    });
  }

  /**
   * The screen that matters most (ТЗ): everything where money and access
   * disagree. Silent drift means someone paid and has no premium — or has
   * premium and stopped paying — and nothing in the product would ever say so.
   */
  @Get('problems')
  @Header('Cache-Control', 'no-store')
  @RequireCapability('finances')
  async problems() {
    const [local, stripeSubs, failures] = await Promise.all([
      this.subRepo.find(),
      this.stripe.listAllSubscriptions(),
      this.eventRepo.find({
        where: { kind: 'payment_failed' },
        order: { createdAt: 'DESC' },
        take: 50,
      }),
    ]);

    const drifts: Drift[] = [];
    const now = Date.now();
    const byExternalId = new Map(local.filter((l) => l.externalId).map((l) => [l.externalId!, l]));
    const seenGuilds = new Set<string>();

    for (const sub of stripeSubs) {
      const guildId = sub.metadata?.guildId ?? null;
      if (guildId) seenGuilds.add(guildId);
      const row = byExternalId.get(sub.id) ?? (guildId ? local.find((l) => l.guildId === guildId) : undefined);
      const stripeActive = sub.status === 'active' || sub.status === 'trialing';
      const stripeUntil = this.stripe.periodEndOfSubscription(sub);
      const guildName = guildId ? this.discord.guilds.cache.get(guildId)?.name ?? null : null;

      if (!row) {
        // Only worth reporting while Stripe still considers it live.
        if (stripeActive) {
          drifts.push({
            kind: 'missing_locally',
            severity: 'critical',
            guildId,
            guildName,
            subscriptionId: sub.id,
            stripeStatus: sub.status,
            localActive: null,
            localUntil: null,
            stripeUntil: stripeUntil?.toISOString() ?? null,
            explanation: guildId
              ? 'Stripe is billing this server but we have no subscription row — the customer is paying without premium.'
              : 'Active Stripe subscription with no guildId in metadata — cannot be matched to a server.',
          });
        }
        continue;
      }

      const localActive = row.active && (!row.currentPeriodEnd || row.currentPeriodEnd.getTime() > now);

      if (stripeActive && !localActive) {
        drifts.push({
          kind: 'paid_but_inactive',
          severity: 'critical',
          guildId: row.guildId,
          guildName,
          subscriptionId: sub.id,
          stripeStatus: sub.status,
          localActive,
          localUntil: row.currentPeriodEnd?.toISOString() ?? null,
          stripeUntil: stripeUntil?.toISOString() ?? null,
          explanation: 'Paid in Stripe, no premium here. Resync grants access immediately.',
        });
      } else if (!stripeActive && localActive) {
        drifts.push({
          kind: 'active_but_cancelled',
          severity: 'warning',
          guildId: row.guildId,
          guildName,
          subscriptionId: sub.id,
          stripeStatus: sub.status,
          localActive,
          localUntil: row.currentPeriodEnd?.toISOString() ?? null,
          stripeUntil: stripeUntil?.toISOString() ?? null,
          explanation: `Stripe says ${sub.status}, we still grant premium.`,
        });
      } else if (
        stripeUntil &&
        row.currentPeriodEnd &&
        // A day of slack: webhooks and clocks are never exactly aligned.
        Math.abs(stripeUntil.getTime() - row.currentPeriodEnd.getTime()) > 86_400_000
      ) {
        drifts.push({
          kind: 'period_mismatch',
          severity: 'warning',
          guildId: row.guildId,
          guildName,
          subscriptionId: sub.id,
          stripeStatus: sub.status,
          localActive,
          localUntil: row.currentPeriodEnd.toISOString(),
          stripeUntil: stripeUntil.toISOString(),
          explanation: 'Period end differs by more than a day — a webhook was probably missed.',
        });
      }
    }

    // Rows claiming Stripe billing with nothing to check against.
    for (const row of local) {
      if (row.provider !== 'stripe' || !row.active) continue;
      if (row.externalId && stripeSubs.some((s) => s.id === row.externalId)) continue;
      if (seenGuilds.has(row.guildId)) continue;
      drifts.push({
        kind: 'no_external_id',
        severity: 'warning',
        guildId: row.guildId,
        guildName: this.discord.guilds.cache.get(row.guildId)?.name ?? null,
        subscriptionId: row.externalId,
        stripeStatus: null,
        localActive: true,
        localUntil: row.currentPeriodEnd?.toISOString() ?? null,
        stripeUntil: null,
        explanation: row.externalId
          ? 'Subscription id not found in Stripe — it may have been deleted there.'
          : 'Marked as a Stripe subscription but has no subscription id.',
      });
    }

    return {
      stripeConfigured: this.stripe.isConfigured(),
      checked: stripeSubs.length,
      drifts: drifts.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'critical' ? -1 : 1)),
      paymentFailures: failures.map((f) => ({
        guildId: f.guildId,
        guildName: f.guildName,
        amount: f.amount,
        currency: f.currency,
        meta: f.meta,
        createdAt: f.createdAt,
      })),
    };
  }

  /** Pull the truth from Stripe for one guild and write it locally. */
  @Post(':guildId/resync')
  @RequireCapability('finances')
  async resync(@Req() req: DevRequest, @Param('guildId') guildId: string, @Body() body: { subscriptionId?: string }) {
    const row = await this.subRepo.findOne({ where: { guildId } });
    const subscriptionId = body?.subscriptionId ?? row?.externalId;
    if (!subscriptionId) throw new BadRequestException('No Stripe subscription id for this guild');

    const sub = await this.stripe.getSubscription(subscriptionId);
    if (!sub) throw new NotFoundException('Subscription not found in Stripe');

    const active = sub.status === 'active' || sub.status === 'trialing';
    const before = row ? { active: row.active, until: row.currentPeriodEnd } : null;
    const status = await this.premium.setPremium(guildId, active, {
      provider: 'stripe',
      externalId: sub.id,
      currentPeriodEnd: this.stripe.periodEndOfSubscription(sub),
    });

    await this.audit.record(req, {
      action: 'subscription.resync',
      objectType: 'guild',
      objectId: guildId,
      before,
      after: { active, stripeStatus: sub.status, subscriptionId: sub.id },
    });
    return status;
  }

  @Post(':guildId/extend')
  @RequireCapability('premiumGrant')
  async extend(
    @Req() req: DevRequest,
    @Param('guildId') guildId: string,
    @Body() body: { days?: number },
  ) {
    const days = Number(body?.days);
    if (!Number.isFinite(days) || days < 1 || days > 3650) {
      throw new BadRequestException('days must be between 1 and 3650');
    }
    const row = await this.subRepo.findOne({ where: { guildId } });
    // Extend from the current end date when it is still in the future,
    // otherwise from today — extending a lapsed sub must not lose days.
    const base =
      row?.currentPeriodEnd && row.currentPeriodEnd.getTime() > Date.now()
        ? row.currentPeriodEnd.getTime()
        : Date.now();
    const until = new Date(base + days * 86_400_000);
    const status = await this.premium.setPremium(guildId, true, {
      plan: row?.plan ?? 'premium',
      provider: row?.provider ?? 'manual',
      externalId: row?.externalId ?? undefined,
      currentPeriodEnd: until,
    });
    await this.audit.record(req, {
      action: 'subscription.extend',
      objectType: 'guild',
      objectId: guildId,
      before: row ? { until: row.currentPeriodEnd } : null,
      after: { until, days },
    });
    return status;
  }

  @Post(':guildId/refund')
  @RequireCapability('finances')
  async refund(@Req() req: DevRequest, @Param('guildId') guildId: string) {
    const row = await this.subRepo.findOne({ where: { guildId } });
    if (!row?.externalId) throw new BadRequestException('No Stripe subscription for this guild');
    const result = await this.stripe.refundLatestInvoice(row.externalId);
    await this.audit.record(req, {
      action: 'subscription.refund',
      objectType: 'guild',
      objectId: guildId,
      after: result as unknown as Record<string, unknown>,
    });
    return result;
  }
}
