import { Cron } from '@nestjs/schedule';
import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Client } from 'discord.js';
import Stripe from 'stripe';
import { Repository } from 'typeorm';

import { BotEventsService } from '../dev-panel/bot-events.service';
import { PremiumPayment } from './entities/premium-payment.entity';
import { PremiumService } from './premium.service';

/**
 * Stripe billing for the Premium subscription (monthly, per guild).
 *
 * Flow:
 *   1. Dashboard calls createCheckoutSession(guildId) → Stripe-hosted page.
 *      The guildId rides in metadata + subscription metadata.
 *   2. Stripe calls our webhook:
 *        checkout.session.completed          → premium ON (period end from sub)
 *        invoice.paid                        → renewals: extend period end
 *        customer.subscription.updated       → sync period end / cancel state
 *        customer.subscription.deleted       → premium OFF
 *      All of them funnel into PremiumService.setPremium — the same single
 *      source of truth the manual admin toggle uses, so feature gates need no
 *      Stripe awareness at all.
 *
 * Required env: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_ID.
 * Optional: FRONTEND_URL (redirect target after checkout).
 */
@Injectable()
export class StripeService {
  private readonly logger = new Logger(StripeService.name);
  private readonly stripe: Stripe | null;

  constructor(
    private readonly config: ConfigService,
    private readonly premium: PremiumService,
    @InjectRepository(PremiumPayment)
    private readonly paymentRepo: Repository<PremiumPayment>,
    @Inject(Client) private readonly discord: Client,
    private readonly botEvents: BotEventsService,
  ) {
    const key = this.config.get<string>('STRIPE_SECRET_KEY');
    this.stripe = key ? new Stripe(key) : null;
    if (!this.stripe) {
      this.logger.warn('STRIPE_SECRET_KEY not set — premium checkout is disabled');
    }
  }

  /**
   * This Stripe subscription is the one behind the guild's Premium row. A
   * cancelled old subscription must not switch off Premium that now comes
   * from Discord, the template gift or an admin grant.
   */
  private async ownsRow(guildId: string, subId: string): Promise<boolean> {
    const row = await this.premium.getSubscriptionRow(guildId);
    if (!row) return true;
    if (row.externalId === subId) return true;
    return row.provider === 'stripe' && !row.externalId;
  }

  /** The yearly price exists (the pricing page shows the yearly plan only then). */
  hasYearly(): boolean {
    return Boolean(this.stripe && this.config.get<string>('STRIPE_PRICE_ID_YEARLY'));
  }

  isConfigured(): boolean {
    return Boolean(
      this.stripe &&
        this.config.get<string>('STRIPE_WEBHOOK_SECRET') &&
        this.config.get<string>('STRIPE_PRICE_ID'),
    );
  }

  /** Stripe-hosted checkout page URL for subscribing a guild to Premium. */
  async createCheckoutSession(guildId: string, userId: string, plan: 'month' | 'year' = 'month'): Promise<string> {
    if (!this.stripe) throw new BadRequestException('Payments are not configured on this bot');
    // Monthly: STRIPE_PRICE_ID. Yearly: STRIPE_PRICE_ID_YEARLY (until it is set, the year option is hidden).
    const priceId = plan === 'year' ? this.config.get<string>('STRIPE_PRICE_ID_YEARLY') : this.config.get<string>('STRIPE_PRICE_ID');
    if (!priceId) throw new BadRequestException(plan === 'year' ? 'The yearly plan is not available yet' : 'STRIPE_PRICE_ID is not configured');

    const frontend = this.config.get<string>('FRONTEND_URL', 'http://localhost:5173');
    const session = await this.stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price: priceId, quantity: 1 }],
      // guildId in BOTH places: session metadata for checkout.session.completed,
      // subscription metadata so later invoice/subscription events carry it too.
      metadata: { guildId, userId },
      subscription_data: { metadata: { guildId, userId } },
      success_url: `${frontend}/premium/success?guild=${encodeURIComponent(guildId)}`,
      cancel_url: `${frontend}/pricing?canceled=1`,
      // One subscription per guild: clientReferenceId helps reconcile manually.
      client_reference_id: guildId,
      allow_promotion_codes: true,
    });
    if (!session.url) throw new BadRequestException('Stripe did not return a checkout URL');
    return session.url;
  }

  /** Stripe Customer Portal URL so subscribers can cancel/update card themselves. */
  async createPortalSession(guildId: string): Promise<string> {
    if (!this.stripe) throw new BadRequestException('Payments are not configured on this bot');
    const status = await this.premium.getSubscriptionRow(guildId);
    if (!status?.externalId) throw new BadRequestException('No active subscription for this server');
    const sub = await this.stripe.subscriptions.retrieve(status.externalId);
    const customerId = typeof sub.customer === 'string' ? sub.customer : sub.customer.id;
    const frontend = this.config.get<string>('FRONTEND_URL', 'http://localhost:5173');
    const portal = await this.stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: `${frontend}/`,
    });
    return portal.url;
  }

  /**
   * Immediately cancel a Stripe subscription (owner-admin cancel, TZ §15.4) —
   * unlike the customer portal flow, this does NOT wait for the period end,
   * and it stops future invoices.
   */
  async cancelSubscriptionNow(externalId: string): Promise<void> {
    if (!this.stripe) throw new BadRequestException('Payments are not configured on this bot');
    await this.stripe.subscriptions.cancel(externalId);
  }

  /**
   * One-off payment checkout for a shop product (TZ-1 §4.1). mode:payment,
   * price built dynamically from the DB (no pre-created Stripe products).
   * metadata.type distinguishes these sessions from premium subscriptions in
   * the shared webhook.
   *
   * NOTE: consent_collection.terms_of_service requires the Terms URL to be
   * set in Stripe Dashboard → Settings → Public details. Link/Apple/Google
   * Pay availability is an account-level Stripe setting.
   */
  /**
   * One-off payment for a made-to-order server (metadata.type=custom_order).
   * Same Stripe account and webhook as shop products; the webhook routes by type.
   */
  async createCustomOrderCheckoutSession(input: {
    userId: string;
    name: string;
    /** CENTS. */
    price: number;
    currency: string;
    imageUrl?: string | null;
  }): Promise<string> {
    if (!this.stripe) throw new BadRequestException('Payments are not configured on this bot');
    const frontend = this.config.get<string>('FRONTEND_URL', 'http://localhost:5173');
    const metadata: Record<string, string> = { type: 'custom_order', discord_user_id: input.userId };
    const session = await this.stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: input.currency.toLowerCase(),
            unit_amount: Math.round(input.price),
            product_data: {
              name: input.name,
              ...(input.imageUrl ? { images: [input.imageUrl] } : {}),
            },
          },
        },
      ],
      consent_collection: { terms_of_service: 'required' },
      custom_text: {
        terms_of_service_acceptance: {
          message: `I agree to the [Terms of Service](${frontend}/terms).`,
        },
      },
      metadata,
      payment_intent_data: { metadata },
      success_url: `${frontend}/custom-orders?status=paid`,
      cancel_url: `${frontend}/custom-server`,
    });
    if (!session.url) throw new BadRequestException('Stripe did not return a checkout URL');
    return session.url;
  }

  async createProductCheckoutSession(input: {
    productId: string;
    templateId: string;
    slug: string;
    name: string;
    /** Price in CENTS (DB stores integer cents — shop TZ §3). */
    price: number;
    currency: string;
    coverImageUrl?: string | null;
    userId: string;
    /** Applied discount in CENTS; price already excludes it. */
    promoCode?: string | null;
    discount?: number | null;
  }): Promise<string> {
    if (!this.stripe) throw new BadRequestException('Payments are not configured on this bot');
    const frontend = this.config.get<string>('FRONTEND_URL', 'http://localhost:5173');
    const metadata: Record<string, string> = {
      type: 'shop_product',
      product_id: input.productId,
      template_id: input.templateId,
      discord_user_id: input.userId,
      // Carried through the webhook so the purchase row records what was used.
      ...(input.promoCode ? { promo_code: input.promoCode } : {}),
      ...(input.discount ? { discount: String(input.discount) } : {}),
    };
    const session = await this.stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: input.currency.toLowerCase(),
            unit_amount: Math.round(input.price), // already cents
            product_data: {
              name: input.promoCode ? `${input.name} (${input.promoCode})` : input.name,
              ...(input.coverImageUrl ? { images: [input.coverImageUrl] } : {}),
            },
          },
        },
      ],
      consent_collection: { terms_of_service: 'required' },
      custom_text: {
        terms_of_service_acceptance: {
          message:
            `I agree to the [Terms of Service](${frontend}/terms) and request immediate ` +
            'delivery, waiving the 14-day EU right of withdrawal once the product is provided.',
        },
      },
      metadata,
      payment_intent_data: { metadata },
      success_url: `${frontend}/purchases?status=success`,
      cancel_url: `${frontend}/shop/${input.slug}`,
    });
    if (!session.url) throw new BadRequestException('Stripe did not return a checkout URL');
    return session.url;
  }

  /** Full refund of a one-off payment (owner admin, TZ-1 §6.3). */
  async refundPaymentIntent(paymentIntentId: string): Promise<void> {
    if (!this.stripe) throw new BadRequestException('Payments are not configured on this bot');
    await this.stripe.refunds.create({ payment_intent: paymentIntentId });
  }

  /** Verify signature and construct the event from the RAW request body. */
  constructWebhookEvent(rawBody: Buffer, signature: string): Stripe.Event {
    if (!this.stripe) throw new BadRequestException('Payments are not configured');
    const secret = this.config.get<string>('STRIPE_WEBHOOK_SECRET');
    if (!secret) throw new BadRequestException('STRIPE_WEBHOOK_SECRET is not configured');
    return this.stripe.webhooks.constructEvent(rawBody, signature, secret);
  }

  /** Route a verified Stripe event into PremiumService. Idempotent by design. */
  async handleEvent(event: Stripe.Event): Promise<void> {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        const guildId = session.metadata?.guildId;
        if (!guildId || session.mode !== 'subscription' || !session.subscription) return;
        const subId = typeof session.subscription === 'string' ? session.subscription : session.subscription.id;
        const periodEnd = await this.fetchPeriodEnd(subId);
        await this.premium.setPremium(guildId, true, {
          provider: 'stripe',
          externalId: subId,
          currentPeriodEnd: periodEnd,
        });
        this.logger.log(`Premium activated for guild ${guildId} (sub ${subId})`);
        return;
      }
      // Two names of the same thing: the webhook in Stripe is subscribed to payment_succeeded.
      case 'invoice.payment_succeeded':
      case 'invoice.paid': {
        const invoice = event.data.object;
        const subId = this.subscriptionIdFromInvoice(invoice);
        if (!subId) return;
        const sub = await this.stripe!.subscriptions.retrieve(subId);
        const guildId = sub.metadata?.guildId;
        if (!guildId) return;
        await this.premium.setPremium(guildId, true, {
          provider: 'stripe',
          externalId: sub.id,
          currentPeriodEnd: this.periodEndOf(sub),
        });
        // Ledger row for the admin Sales view. invoice.paid also fires for the
        // very first payment, so recording only here counts each sale once.
        await this.premium.setPaymentFailed(guildId, false);
        // Stripe may send both events for one invoice: count it once.
        if (!(await this.recordPayment(guildId, invoice, this.periodEndOf(sub)))) return;
        void this.botEvents.record({
          kind: 'premium_purchase',
          guildId,
          guildName: this.discord.guilds.cache.get(guildId)?.name ?? null,
          amount: invoice.amount_paid ?? 0,
          currency: (invoice.currency ?? 'usd').toUpperCase(),
          meta: {
            plan: 'premium',
            renewal: invoice.billing_reason !== 'subscription_create',
          },
        });
        this.logger.log(`Premium renewed for guild ${guildId} until ${this.periodEndOf(sub)?.toISOString()}`);
        return;
      }
      case 'customer.subscription.updated': {
        const sub = event.data.object;
        const guildId = sub.metadata?.guildId;
        if (!guildId) return;
        // active/trialing keep premium (period end still bounds it).
        // past_due = the renewal charge failed and Stripe is retrying: Terms §4.6
        // promise 7 days to fix the card, so Premium stays until then. A later
        // successful charge (invoice.paid) sets the full period again.
        const graceUntil = sub.status === 'past_due' ? this.graceEndOf(sub) : null;
        const on = sub.status === 'active' || sub.status === 'trialing' || graceUntil !== null;
        if (!on && !(await this.ownsRow(guildId, sub.id))) return; // Premium now comes from elsewhere (Discord, gift, admin)
        await this.premium.setPremium(guildId, on, {
          provider: 'stripe',
          externalId: sub.id,
          currentPeriodEnd: graceUntil ?? this.periodEndOf(sub),
        });
        return;
      }
      case 'customer.subscription.deleted': {
        const sub = event.data.object;
        const guildId = sub.metadata?.guildId;
        if (!guildId) return;
        if (!(await this.ownsRow(guildId, sub.id))) {
          this.logger.log(`Old Stripe subscription ${sub.id} ended for ${guildId}; Premium comes from elsewhere now, left as is`);
          return;
        }
        await this.premium.setPremium(guildId, false, {
          provider: 'stripe',
          externalId: sub.id,
        });
        this.logger.log(`Premium canceled for guild ${guildId}`);
        void this.botEvents.record({
          kind: 'premium_cancel',
          guildId,
          guildName: this.discord.guilds.cache.get(guildId)?.name ?? null,
          meta: { reason: sub.cancellation_details?.reason ?? null },
        });
        return;
      }
      case 'invoice.payment_failed': {
        const invoice = event.data.object;
        const subId = this.subscriptionIdFromInvoice(invoice);
        if (!subId) return;
        const sub = await this.stripe!.subscriptions.retrieve(subId).catch(() => null);
        const guildId = sub?.metadata?.guildId;
        if (!guildId) return;
        if (sub && (await this.ownsRow(guildId, sub.id))) await this.premium.setPaymentFailed(guildId, true);
        // Premium is NOT revoked here — Stripe retries, and the period end
        // already bounds access. The dashboard just has to surface it.
        this.logger.warn(`Payment failed for guild ${guildId} (invoice ${invoice.id})`);
        void this.botEvents.record({
          kind: 'payment_failed',
          guildId,
          guildName: this.discord.guilds.cache.get(guildId)?.name ?? null,
          amount: invoice.amount_due ?? 0,
          currency: (invoice.currency ?? 'usd').toUpperCase(),
          meta: { attempt: invoice.attempt_count ?? null, status: sub?.status ?? null },
        });
        return;
      }
      default:
        // Unhandled event types are fine — we only subscribed to what we need.
        return;
    }
  }

  /**
   * Append a premium payment. Keyed by Stripe invoice id — a redelivered
   * webhook hits the unique index and is silently ignored.
   */
  private async recordPayment(
    guildId: string,
    invoice: Stripe.Invoice,
    periodEnd: Date | null,
    paidAt?: Date,
  ): Promise<boolean> {
    try {
      const existing = await this.paymentRepo.findOne({ where: { externalId: invoice.id } });
      if (existing) return false;
      await this.paymentRepo.save(
        this.paymentRepo.create({
          guildId,
          guildName: this.discord.guilds.cache.get(guildId)?.name ?? null,
          provider: 'stripe',
          externalId: invoice.id ?? null,
          amount: invoice.amount_paid ?? 0,
          currency: (invoice.currency ?? 'usd').toUpperCase(),
          periodEnd,
          // billing_reason tells a first purchase apart from a renewal.
          kind: invoice.billing_reason === 'subscription_create' ? 'checkout' : 'renewal',
          ...(paidAt ? { createdAt: paidAt } : {}),
        }),
      );
      return true;
    } catch (e) {
      // Never let bookkeeping break the webhook — premium is already granted.
      this.logger.warn(`premium payment not recorded for ${guildId}: ${(e as Error).message}`);
      return false;
    }
  }

  /** Once a day: write down paid invoices a webhook missed (also fills in the ones from before 24.12.2026). */
  @Cron('25 4 * * *', { name: 'premium.payments' })
  async syncPayments(): Promise<number> {
    if (!this.stripe) return 0;
    let added = 0;
    for (const row of await this.premium.stripeRows()) {
      try {
        const sub = await this.stripe.subscriptions.retrieve(row.externalId);
        const invoices = await this.stripe.invoices.list({ subscription: row.externalId, status: 'paid', limit: 24 });
        for (const inv of invoices.data) {
          const paid = inv.status_transitions?.paid_at ?? inv.created;
          if (await this.recordPayment(row.guildId, inv, this.periodEndOf(sub), new Date(paid * 1000))) added++;
        }
        if (sub.status === 'past_due' !== row.failed) await this.premium.setPaymentFailed(row.guildId, sub.status === 'past_due');
      } catch (e) {
        this.logger.warn(`payment sync for ${row.guildId}: ${(e as Error).message}`);
      }
    }
    if (added) this.logger.log(`Payment sync: ${added} invoices added`);
    return added;
  }

  // ── Reconciliation helpers (dev panel stage 3) ────────

  /** Raw Stripe state for one subscription, or null when it is gone. */
  async getSubscription(subscriptionId: string): Promise<Stripe.Subscription | null> {
    if (!this.stripe) return null;
    return this.stripe.subscriptions.retrieve(subscriptionId).catch(() => null);
  }

  /**
   * Every subscription Stripe knows about. Used to find guilds that PAID but
   * have no active row locally — the failure mode that costs us customers.
   */
  async listAllSubscriptions(limit = 100): Promise<Stripe.Subscription[]> {
    if (!this.stripe) return [];
    const out: Stripe.Subscription[] = [];
    let startingAfter: string | undefined;
    // Cap the walk: an admin screen must not hang on a huge account.
    for (let page = 0; page < 10; page += 1) {
      const res = await this.stripe.subscriptions.list({
        limit: Math.min(limit, 100),
        status: 'all',
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      });
      out.push(...res.data);
      if (!res.has_more || !res.data.length) break;
      startingAfter = res.data[res.data.length - 1].id;
    }
    return out;
  }

  /** Refund the latest paid invoice of a subscription (support gesture). */
  async refundLatestInvoice(subscriptionId: string): Promise<{ refunded: number; currency: string }> {
    if (!this.stripe) throw new BadRequestException('Payments are not configured');
    const invoices = await this.stripe.invoices.list({ subscription: subscriptionId, limit: 1 });
    const invoice = invoices.data[0];
    const paymentIntent = (invoice as unknown as { payment_intent?: string | { id: string } })
      ?.payment_intent;
    const intentId = typeof paymentIntent === 'string' ? paymentIntent : paymentIntent?.id;
    if (!invoice || !intentId) throw new BadRequestException('No refundable invoice found');
    const refund = await this.stripe.refunds.create({ payment_intent: intentId });
    return { refunded: refund.amount ?? 0, currency: (refund.currency ?? 'usd').toUpperCase() };
  }

  periodEndOfSubscription(sub: Stripe.Subscription): Date | null {
    return this.periodEndOf(sub);
  }

  // ── Internals ─────────────────────────────────────────

  private async fetchPeriodEnd(subscriptionId: string): Promise<Date | null> {
    try {
      const sub = await this.stripe!.subscriptions.retrieve(subscriptionId);
      return this.periodEndOf(sub);
    } catch {
      return null;
    }
  }

  /** current_period_end moved from Subscription to its items in newer API versions. */
  private periodEndOf(sub: Stripe.Subscription): Date | null {
    const legacy = (sub as unknown as { current_period_end?: number }).current_period_end;
    const itemEnd = sub.items?.data?.[0]?.current_period_end;
    const ts = legacy ?? itemEnd;
    return ts ? new Date(ts * 1000) : null;
  }

  /** Unpaid renewal: Premium works 7 more days from the start of the unpaid period (Terms §4.6). */
  private graceEndOf(sub: Stripe.Subscription): Date | null {
    const legacy = (sub as unknown as { current_period_start?: number }).current_period_start;
    const ts = legacy ?? sub.items?.data?.[0]?.current_period_start;
    return ts ? new Date((ts + 7 * 86_400) * 1000) : null;
  }

  private subscriptionIdFromInvoice(invoice: Stripe.Invoice): string | null {
    // API ≥2025: invoice.parent.subscription_details.subscription; older: invoice.subscription.
    const legacy = (invoice as unknown as { subscription?: string | { id: string } }).subscription;
    if (legacy) return typeof legacy === 'string' ? legacy : legacy.id;
    const parent = (invoice as unknown as {
      parent?: { subscription_details?: { subscription?: string | { id: string } } };
    }).parent;
    const viaParent = parent?.subscription_details?.subscription;
    if (viaParent) return typeof viaParent === 'string' ? viaParent : viaParent.id;
    return null;
  }
}
