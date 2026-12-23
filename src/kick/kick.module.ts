import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { DashboardModule } from '../dashboard/dashboard.module';
import { LevelingModule } from '../leveling/leveling.module';
import { KICK_ENTITIES } from './entities/kick.entities';
import { KickApiService } from './kick-api.service';
import { KickCommands } from './kick.commands';
import { KickController, KickWebhookController } from './kick.controller';
import { KickService } from './kick.service';
import { KickWatcher } from './kick-watcher.service';

/**
 * Kick: one message per stream (live → games → story), personal "ping me" bell,
 * subscriber counter. Kick's developer terms: API data is kept for 24 hours at
 * most, is not sold (so its numbers are free here, Premium sells only our own
 * features) and names of subscribers or gifters are not shown without their
 * consent. Idle without KICK_CLIENT_ID / KICK_CLIENT_SECRET.
 */
@Module({
  imports: [TypeOrmModule.forFeature(KICK_ENTITIES), DashboardModule, LevelingModule],
  controllers: [KickController, KickWebhookController],
  providers: [KickApiService, KickService, KickWatcher, KickCommands],
})
export class KickModule {}
