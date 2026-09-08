import { forwardRef, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DashboardController } from './dashboard.controller';
import { GuildsController } from './guilds.controller';
import { GuildsService } from './guilds.service';
import { LogsModule } from '../logs/logs.module';
import { ServerTemplatesModule } from '../server-templates/server-templates.module';
import { UserTemplateAccess } from '../server-templates/entities/user-template-access.entity';
import { LogEvent } from '../logs/entities/log-event.entity';
import { AlertSettings } from '../logs/entities/alert-settings.entity';
import { SecuritySettings } from '../security/entities/security.entities';
import { ServerSnapshot } from '../security/entities/snapshot.entity';
import { XpEventLog } from '../leveling/entities/xp-event-log.entity';
import { UserXp } from '../leveling/entities/user-xp.entity';
import { EmojiUsage, GuildMessageStat, InviteAttribution } from './entities/overview-stats.entities';
import { OverviewController } from './overview.controller';
import { OverviewService } from './overview.service';
import { OverviewStatsListeners } from './overview-stats.listeners';
import { BotUserActivity } from '../dev-panel/entities/bot-metrics.entities';
import { PublicStatsController } from './public-stats.controller';

@Module({
  imports: [
    forwardRef(() => LogsModule),
    ServerTemplatesModule,
    TypeOrmModule.forFeature([
      BotUserActivity,
      UserTemplateAccess,
      GuildMessageStat,
      EmojiUsage,
      InviteAttribution,
      LogEvent,
      XpEventLog,
      UserXp,
      SecuritySettings,
      AlertSettings,
      ServerSnapshot,
    ]),
  ],
  controllers: [PublicStatsController, DashboardController, GuildsController, OverviewController],
  providers: [GuildsService, OverviewService, OverviewStatsListeners],
  exports: [GuildsService],
})
export class DashboardModule {}
