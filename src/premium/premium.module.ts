import { forwardRef, Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { DashboardModule } from '../dashboard/dashboard.module';
import { StoreModule } from '../store/store.module';
import { AdminSubscriptionsController } from './admin-subscriptions.controller';
import { GuildSubscription } from './entities/guild-subscription.entity';
import { DevPanelModule } from '../dev-panel/dev-panel.module';
import { PremiumPayment } from './entities/premium-payment.entity';
import { SubscriptionAuditLog } from './entities/subscription-audit-log.entity';
import { PremiumController } from './premium.controller';
import { PremiumService } from './premium.service';
import { StripeService } from './stripe.service';
import { StripeWebhookController } from './stripe-webhook.controller';
import { DiscordEntitlementsService } from './discord-entitlements.service';
import { PremiumTrial } from './trial/premium-trial.entity';
import { PremiumTrialService } from './trial/premium-trial.service';

/**
 * @Global so any module (commands, listeners, controllers) can inject
 * PremiumService and call the single `isPremium(guildId)` gate without
 * importing this module — satisfies the TZ "centralized check" mandate.
 *
 * DashboardModule is imported (via forwardRef) only for GuildsService, used in
 * the controller's access check.
 */
@Global()
@Module({
  imports: [
    TypeOrmModule.forFeature([GuildSubscription, SubscriptionAuditLog, PremiumPayment, PremiumTrial]),
    forwardRef(() => DashboardModule),
    // Business events for the dev dashboard feed (stage 2).
    forwardRef(() => DevPanelModule),
    // Shop checkout sessions share the Stripe account/webhook with premium —
    // the webhook controller routes shop events into StoreService (TZ-1 §4.2).
    forwardRef(() => StoreModule),
  ],
  controllers: [PremiumController, StripeWebhookController, AdminSubscriptionsController],
  providers: [PremiumService, StripeService, PremiumTrialService, DiscordEntitlementsService],
  exports: [PremiumService, StripeService, PremiumTrialService, DiscordEntitlementsService],
})
export class PremiumModule {}
