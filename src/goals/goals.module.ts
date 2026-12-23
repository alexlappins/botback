import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { DashboardModule } from '../dashboard/dashboard.module';
import { UserXp } from '../leveling/entities/user-xp.entity';
import { LevelingModule } from '../leveling/leveling.module';
import { XpEventLog } from '../leveling/entities/xp-event-log.entity';
import { TikTokLink } from '../tiktok/entities/tiktok.entities';
import { Goal } from './entities/goal.entity';
import { GoalsCommands } from './goals.commands';
import { GoalsController } from './goals.controller';
import { GoalsEngine } from './goals-engine.service';

/** Premium "Server goals": several goals per server, /goal cards, announcements, live board, rewards. */
@Module({
  imports: [TypeOrmModule.forFeature([Goal, UserXp, XpEventLog, TikTokLink]), LevelingModule, DashboardModule],
  controllers: [GoalsController],
  providers: [GoalsEngine, GoalsCommands],
  exports: [GoalsEngine],
})
export class GoalsModule {}
