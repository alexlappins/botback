import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { DashboardModule } from '../dashboard/dashboard.module';
import { LevelingModule } from '../leveling/leveling.module';
import { TIKTOK_ENTITIES } from './entities/tiktok.entities';
import { TikTokApiService } from './tiktok-api.service';
import { TikTokWatcher } from './tiktok-watcher.service';
import { TikTokCommands } from './tiktok.commands';
import { TikTokController, TikTokPublicController } from './tiktok.controller';
import { TikTokService } from './tiktok.service';

/**
 * TikTok through the official API (Login Kit + Display API): new videos with live
 * numbers, milestones, weekly recap, follower counter, and one-tap LIVE posts.
 * Without TIKTOK_CLIENT_KEY/SECRET the checks stay idle; LIVE posts work anyway.
 */
@Module({
  imports: [TypeOrmModule.forFeature(TIKTOK_ENTITIES), DashboardModule, LevelingModule],
  controllers: [TikTokController, TikTokPublicController],
  providers: [TikTokApiService, TikTokService, TikTokWatcher, TikTokCommands],
})
export class TikTokModule {}
