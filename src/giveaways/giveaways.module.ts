import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { DashboardModule } from '../dashboard/dashboard.module';
import { Goal } from '../goals/entities/goal.entity';
import { UserXp } from '../leveling/entities/user-xp.entity';
import { XpEventLog } from '../leveling/entities/xp-event-log.entity';
import { LevelingModule } from '../leveling/leveling.module';
import { ModCase } from '../moderation/entities/moderation.entities';
import { ViewerLink } from '../twitch/entities/twitch-features.entities';
import { Giveaway, GiveawayEntry, GiveawaySettings, GiveawayTemplate } from './entities/giveaway.entities';
import { GiveawaysComponents } from './giveaways.components';
import { GiveawaysController } from './giveaways.controller';
import { GiveawaysService } from './giveaways.service';

/** Giveaways: requirements from our modules, bonus entries, claim + codes, stream / goal / weekly starts, winner card. */
@Module({
  imports: [TypeOrmModule.forFeature([GiveawaySettings, Giveaway, GiveawayEntry, GiveawayTemplate, UserXp, XpEventLog, ModCase, ViewerLink, Goal]), DashboardModule, LevelingModule],
  controllers: [GiveawaysController],
  providers: [GiveawaysService, GiveawaysComponents],
})
export class GiveawaysModule {}
