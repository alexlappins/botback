import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DepartedGuild } from './departed-guild.entity';
import { GuildRetentionService } from './guild-retention.service';

@Module({ imports: [TypeOrmModule.forFeature([DepartedGuild])], providers: [GuildRetentionService] })
export class RetentionModule {}
