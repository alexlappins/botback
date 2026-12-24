import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { DashboardModule } from '../dashboard/dashboard.module';
import { LevelingModule } from '../leveling/leveling.module';
import { BirthdaysCommands } from './birthdays.commands';
import { BirthdaysController } from './birthdays.controller';
import { BirthdaysService } from './birthdays.service';
import { BIRTHDAY_ENTITIES } from './entities/birthday.entities';

/** Members save a day and a month themselves; the bot greets with a card and a role for the day. */
@Module({
  imports: [TypeOrmModule.forFeature(BIRTHDAY_ENTITIES), DashboardModule, LevelingModule],
  controllers: [BirthdaysController],
  providers: [BirthdaysService, BirthdaysCommands],
})
export class BirthdaysModule {}
