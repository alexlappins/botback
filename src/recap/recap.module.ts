import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { DashboardModule } from '../dashboard/dashboard.module';
import { LevelingModule } from '../leveling/leveling.module';
import { StreamSubscription } from '../twitch/entities/stream-subscription.entity';
import { YouTubeModule } from '../youtube/youtube.module';
import { RECAP_ENTITIES } from './entities/recap.entities';
import { RecapController } from './recap.controller';
import { RecapService } from './recap.service';

/**
 * One card a week. Hours on air come from our own Twitch log. YouTube's numbers
 * are shown raw and in their own block (no mixing, no growth: YouTube's rules).
 * Kick is not here: its data may be kept for 24 hours only.
 */
@Module({
  imports: [TypeOrmModule.forFeature([...RECAP_ENTITIES, StreamSubscription]), DashboardModule, LevelingModule, YouTubeModule],
  controllers: [RecapController],
  providers: [RecapService],
})
export class RecapModule {}
