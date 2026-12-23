import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { ButtonBuilder, ButtonStyle, Client, type Entitlement } from 'discord.js';
import { Context, On, type ContextOf } from 'necord';
import { Repository } from 'typeorm';

import { GuildSubscription } from './entities/guild-subscription.entity';
import { PremiumService } from './premium.service';

/**
 * Premium bought inside Discord (Premium Apps guild subscription, $5.99/month,
 * SKU set in DISCORD_PREMIUM_SKU_ID). Discord tells us through entitlement
 * events; an hourly pass re-reads the list so a missed event can't leave a
 * buyer without Premium or keep a cancelled one forever.
 *
 * Nothing here runs until DISCORD_PREMIUM_SKU_ID is set, so the code can ship
 * before the SKU is published.
 *
 * A paid Stripe subscription is never overwritten: if a server somehow pays in
 * both places, Stripe stays in charge of the row and Discord's is logged.
 */
@Injectable()
export class DiscordEntitlementsService {
  private readonly logger = new Logger(DiscordEntitlementsService.name);

  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly config: ConfigService,
    private readonly premium: PremiumService,
    @InjectRepository(GuildSubscription) private readonly subRepo: Repository<GuildSubscription>,
  ) {}

  get skuId(): string | null {
    const v = this.config.get<string>('DISCORD_PREMIUM_SKU_ID')?.trim();
    return v && /^\d{17,20}$/.test(v) ? v : null;
  }

  /** Discord's own "Subscribe" button for messages, or null when the SKU is not live. */
  premiumButton(): ButtonBuilder | null {
    const sku = this.skuId;
    return sku ? new ButtonBuilder().setStyle(ButtonStyle.Premium).setSKUId(sku) : null;
  }

  @On('entitlementCreate')
  async onCreate(@Context() [e]: ContextOf<'entitlementCreate'>) {
    await this.apply(e);
  }

  @On('entitlementUpdate')
  async onUpdate(@Context() [, e]: ContextOf<'entitlementUpdate'>) {
    await this.apply(e);
  }

  @On('entitlementDelete')
  async onDelete(@Context() [e]: ContextOf<'entitlementDelete'>) {
    await this.apply(e, true);
  }

  private async apply(e: Entitlement, deleted = false): Promise<void> {
    try {
      const sku = this.skuId;
      if (!sku || e.skuId !== sku || !e.guildId) return;
      const row = await this.subRepo.findOne({ where: { guildId: e.guildId } });
      const live = !deleted && !e.deleted && e.isActive();
      if (live) {
        const stripeLive = row?.active && row.provider === 'stripe' && (!row.currentPeriodEnd || row.currentPeriodEnd.getTime() > Date.now());
        if (stripeLive) {
          this.logger.warn(`Guild ${e.guildId} has Premium from Stripe and Discord at once (entitlement ${e.id}); keeping Stripe`);
          return;
        }
        await this.premium.setPremium(e.guildId, true, { plan: 'premium', provider: 'discord', externalId: e.id, currentPeriodEnd: e.endsAt ?? null });
        this.logger.log(`Discord Premium on for ${e.guildId} until ${e.endsAt?.toISOString() ?? 'open'}`);
      } else if (row?.provider === 'discord' && row.externalId === e.id && row.active) {
        await this.premium.setPremium(e.guildId, false, {});
        this.logger.log(`Discord Premium off for ${e.guildId} (entitlement ${e.id} ended)`);
      }
    } catch (err) {
      this.logger.warn(`Entitlement ${e.id} not applied: ${(err as Error).message}`);
    }
  }

  /** Hourly: re-read Discord's list so a missed event fixes itself. */
  @Cron('41 * * * *', { name: 'premium.discord-entitlements' })
  async reconcile(): Promise<void> {
    const sku = this.skuId;
    if (!sku || !this.client.application) return;
    try {
      const seen = new Set<string>();
      let after: string | undefined;
      for (let page = 0; page < 20; page += 1) {
        const list = await this.client.application.entitlements.fetch({ skus: [sku], excludeEnded: true, limit: 100, after, cache: false });
        for (const e of list.values()) {
          seen.add(e.id);
          await this.apply(e);
        }
        if (list.size < 100) break;
        after = [...list.keys()].sort().pop();
      }
      // Discord rows whose entitlement is no longer listed have ended.
      const ours = await this.subRepo.find({ where: { provider: 'discord', active: true } });
      for (const r of ours) {
        if (r.externalId && !seen.has(r.externalId)) {
          await this.premium.setPremium(r.guildId, false, {});
          this.logger.log(`Discord Premium off for ${r.guildId} (entitlement ${r.externalId} no longer active)`);
        }
      }
    } catch (err) {
      this.logger.warn(`Entitlement reconcile failed: ${(err as Error).message}`);
    }
  }
}
