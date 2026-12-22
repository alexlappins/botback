import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { DashboardModule } from '../dashboard/dashboard.module';
import { GoalsModule } from '../goals/goals.module';
import { UserXp } from '../leveling/entities/user-xp.entity';
import { StreamSubscription } from '../twitch/entities/stream-subscription.entity';
import { CustomCommandsController } from './custom-commands.controller';
import { CustomCommandsService } from './custom-commands.service';
import { AutoResponse, CcSettings, CcUsageDaily, CustomCommand } from './entities/custom-command.entities';

/** The server's own commands (slash + prefix) and autoresponses. Off until the owner turns it on. */
@Module({
  imports: [TypeOrmModule.forFeature([CcSettings, CustomCommand, AutoResponse, CcUsageDaily, UserXp, StreamSubscription]), DashboardModule, GoalsModule],
  controllers: [CustomCommandsController],
  providers: [CustomCommandsService],
})
export class CustomCommandsModule {}
