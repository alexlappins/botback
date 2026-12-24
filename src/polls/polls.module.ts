import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { DashboardModule } from '../dashboard/dashboard.module';
import { LevelingModule } from '../leveling/leveling.module';
import { POLL_ENTITIES } from './entities/poll.entities';
import { PollsCommands } from './polls.commands';
import { PollsController } from './polls.controller';
import { PollsService } from './polls.service';

/** Polls with buttons and a card that is redrawn while people vote. */
@Module({
  imports: [TypeOrmModule.forFeature(POLL_ENTITIES), DashboardModule, LevelingModule],
  controllers: [PollsController],
  providers: [PollsService, PollsCommands],
})
export class PollsModule {}
