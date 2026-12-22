import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { DashboardModule } from '../dashboard/dashboard.module';
import { AutomodListener } from './automod.listener';
import { ModAppeal, ModAutomodHit, ModCase, ModReport, ModSettings } from './entities/moderation.entities';
import { ModerationCommands } from './moderation.commands';
import { ModerationComponents } from './moderation.components';
import { ModerationController } from './moderation.controller';
import { ModerationService } from './moderation.service';
import { ReasonAutocomplete } from './reason.autocomplete';

/** Moderation: cases, points & ladder, commands, automod, reports, appeals. */
@Module({
  imports: [TypeOrmModule.forFeature([ModSettings, ModCase, ModReport, ModAppeal, ModAutomodHit]), DashboardModule],
  controllers: [ModerationController],
  providers: [ModerationService, ModerationCommands, ModerationComponents, AutomodListener, ReasonAutocomplete],
  exports: [ModerationService],
})
export class ModerationModule {}
