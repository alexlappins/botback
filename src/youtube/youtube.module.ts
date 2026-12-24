import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { DashboardModule } from '../dashboard/dashboard.module';
import { LevelingModule } from '../leveling/leveling.module';
import { YOUTUBE_ENTITIES } from './entities/youtube.entities';
import { YouTubeApiService } from './youtube-api.service';
import { YouTubeCommands } from './youtube.commands';
import { YouTubeController, YouTubeWebhookController } from './youtube.controller';
import { YouTubeService } from './youtube.service';
import { YouTubeWatcher } from './youtube-watcher.service';

/**
 * YouTube: new videos and Shorts, premieres, scheduled streams with a reminder
 * bell, one message from "soon" to "ended", milestones, subscriber counter.
 * YouTube's rules forbid calculated metrics and rewards for engagement, so
 * there are no recaps, percentages or goals here. Idle without YOUTUBE_API_KEY.
 */
@Module({
  imports: [TypeOrmModule.forFeature(YOUTUBE_ENTITIES), DashboardModule, LevelingModule],
  controllers: [YouTubeController, YouTubeWebhookController],
  providers: [YouTubeApiService, YouTubeService, YouTubeWatcher, YouTubeCommands],
  exports: [YouTubeService],
})
export class YouTubeModule {}
