import { forwardRef, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DashboardModule } from '../dashboard/dashboard.module';
import { DevPanelModule } from '../dev-panel/dev-panel.module';
import { GuildNoticesService } from './guild-notices.service';
import { DevSourcesController, NoticesController, SourcesController } from './notices.controllers';
import { DeliveryIssue, GuildNotice, SiteDaily } from './notices.entities';
import { SiteStatsService } from './site-stats.service';

@Module({
  imports: [TypeOrmModule.forFeature([DeliveryIssue, GuildNotice, SiteDaily]), forwardRef(() => DashboardModule), forwardRef(() => DevPanelModule)],
  controllers: [NoticesController, SourcesController, DevSourcesController],
  providers: [GuildNoticesService, SiteStatsService],
})
export class NoticesModule {}
