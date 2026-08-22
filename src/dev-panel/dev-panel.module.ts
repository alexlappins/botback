import { forwardRef, Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';

import { GuildMessageStat } from '../dashboard/entities/overview-stats.entities';
import { PremiumModule } from '../premium/premium.module';
import { Purchase } from '../store/entities/purchase.entity';
import { GuildSubscription } from '../premium/entities/guild-subscription.entity';
import { PremiumPayment } from '../premium/entities/premium-payment.entity';
import { AdminAuditService } from './admin-audit.service';
import { BotEventsService } from './bot-events.service';
import { BotHealthService } from './bot-health.service';
import { BotTelemetryListeners } from './bot-telemetry.listeners';
import { DevAccessService } from './dev-access.service';
import { DevController } from './dev.controller';
import { DevDashboardController } from './dev-dashboard.controller';
import { ServerTemplatesModule } from '../server-templates/server-templates.module';
import { ServerTemplate } from '../server-templates/entities/server-template.entity';
import { TemplateCategory } from '../server-templates/entities/template-category.entity';
import { TemplateChannel } from '../server-templates/entities/template-channel.entity';
import { TemplateVersion } from '../server-templates/entities/template-version.entity';
import { StoreModule } from '../store/store.module';
import { PromoCode } from '../store/entities/promo-code.entity';
import { StoreTemplate } from '../store/entities/store-template.entity';
import { UserTemplateAccess } from '../server-templates/entities/user-template-access.entity';
import { DevServersController } from './dev-servers.controller';
import { DevShopController } from './dev-shop.controller';
import { DevTemplatesController } from './dev-templates.controller';
import { DevSubscriptionsController } from './dev-subscriptions.controller';
import { DevUsersController } from './dev-users.controller';
import { GuildModulesService } from './guild-modules.service';
import { BlockedGuild, BlockedUser } from './entities/block.entities';
import { DevGuard } from './dev.guard';
import { AdminAuditLog } from './entities/admin-audit-log.entity';
import { BotEvent } from './entities/bot-event.entity';
import {
  BotGuildActivity,
  BotMetricDaily,
  BotUserActivity,
} from './entities/bot-metrics.entities';
import { DevUser } from './entities/dev-user.entity';
import { ErrorEventFilter } from './error-event.filter';
import { DbLoggerService } from './logs/db-logger.service';
import { DevLogsController } from './logs/dev-logs.controller';
import {
  DiscordApiLog,
  ErrorGroup,
  StripeWebhookLog,
  SystemLog,
} from './logs/entities/log-entities';
import { ErrorGroupsService } from './logs/error-groups.service';
import { IntegrationLogsService } from './logs/integration-logs.service';
import { LogRetentionService } from './logs/log-retention.service';
import { MetricsRollupService } from './metrics-rollup.service';

/**
 * Dev panel (owner tooling). Stage 1: access control, roles, 2FA, audit log.
 * Exported so later stages — and existing admin controllers being migrated —
 * can reuse the guard and the audit writer.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      DevUser,
      AdminAuditLog,
      BotEvent,
      BotMetricDaily,
      BotUserActivity,
      BotGuildActivity,
      // Read-only here: metrics need subscription state and message volume.
      GuildSubscription,
      PremiumPayment,
      GuildMessageStat,
      Purchase,
      BlockedGuild,
      BlockedUser,
      // Template constructor screens (stage 4).
      ServerTemplate,
      StoreTemplate,
      TemplateChannel,
      TemplateCategory,
      TemplateVersion,
      PromoCode,
      UserTemplateAccess,
      // Logging subsystem (stage 6).
      SystemLog,
      ErrorGroup,
      StripeWebhookLog,
      DiscordApiLog,
    ]),
    ServerTemplatesModule,
    forwardRef(() => StoreModule),
    // Premium/Stripe services power the subscription screens; forwardRef
    // because PremiumModule already imports this module for the event feed.
    forwardRef(() => PremiumModule),
  ],
  controllers: [
    DevController,
    DevDashboardController,
    DevServersController,
    DevTemplatesController,
    DevShopController,
    DevLogsController,
    DevSubscriptionsController,
    DevUsersController,
  ],
  providers: [
    DevAccessService,
    AdminAuditService,
    DevGuard,
    BotEventsService,
    BotHealthService,
    BotTelemetryListeners,
    MetricsRollupService,
    GuildModulesService,
    DbLoggerService,
    ErrorGroupsService,
    IntegrationLogsService,
    LogRetentionService,
    // Global: turns unhandled 5xx into feed rows for the errors block.
    { provide: APP_FILTER, useClass: ErrorEventFilter },
  ],
  exports: [
    DevAccessService,
    AdminAuditService,
    DevGuard,
    BotEventsService,
    DbLoggerService,
    ErrorGroupsService,
    IntegrationLogsService,
  ],
})
export class DevPanelModule {}
