import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { WelcomeConfig } from './entities/welcome-config.entity';
import { WelcomeTemplate } from './entities/welcome-template.entity';
import { GoodbyeConfig } from './entities/goodbye-config.entity';
import { GoodbyeTemplate } from './entities/goodbye-template.entity';
import { GuildMemberSeen } from './entities/guild-member-seen.entity';
import { ServerGoal } from './entities/server-goal.entity';
import { GoalsService } from './goals.service';
import { GoalsController } from './goals.controller';
import { LevelingModule } from '../leveling/leveling.module';
import { GoalsModule } from '../goals/goals.module';

import { WelcomeService } from './welcome.service';
import { WelcomeController } from './welcome.controller';
import { WelcomeListeners } from './welcome.listeners';
import { ImageRendererService } from './image-renderer.service';

import { DashboardModule } from '../dashboard/dashboard.module';

/**
 * Welcome / Goodbye system (Iteration 1 — text only).
 * Iteration 2 will add custom canvas image generation + returning-member detection.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      WelcomeConfig,
      WelcomeTemplate,
      GoodbyeConfig,
      GoodbyeTemplate,
      GuildMemberSeen,
      ServerGoal,
    ]),
    DashboardModule,
    LevelingModule,
    GoalsModule,
  ],
  controllers: [WelcomeController, GoalsController],
  providers: [WelcomeService, WelcomeListeners, ImageRendererService, GoalsService],
  exports: [WelcomeService],
})
export class WelcomeModule {}
