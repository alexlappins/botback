import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './auth/auth.module';
import { CommonModule } from './common/common.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { DiscordModule } from './discord/discord.module';
import { GuildDataModule } from './guild-data/guild-data.module';
import { LogsModule } from './logs/logs.module';
import { MessageConstructorModule } from './message-constructor/message-constructor.module';
import { ReactionRolesModule } from './reaction-roles/reaction-roles.module';
import { ServerStatsModule } from './server-stats/server-stats.module';
import { ServerTemplatesModule } from './server-templates/server-templates.module';
import { StoreModule } from './store/store.module';
import { TemplatesModule } from './templates/templates.module';
import { UploadModule } from './upload/upload.module';
import { WelcomeModule } from './welcome/welcome.module';
import { GoalsModule } from './goals/goals.module';
import { ModerationModule } from './moderation/moderation.module';
import { TicketsModule } from './tickets/tickets.module';
import { BirthdaysModule } from './birthdays/birthdays.module';
import { GiveawaysModule } from './giveaways/giveaways.module';
import { PollsModule } from './polls/polls.module';
import { RecapModule } from './recap/recap.module';
import { CustomCommandsModule } from './custom-commands/custom-commands.module';
import { LevelingModule } from './leveling/leveling.module';
import { FeatureFlagsModule } from './common/feature-flags/feature-flags.module';
import { TwitchModule } from './twitch/twitch.module';
import { KickModule } from './kick/kick.module';
import { NoticesModule } from './notices/notices.module';
import { RetentionModule } from './retention/retention.module';
import { TikTokModule } from './tiktok/tiktok.module';
import { YouTubeModule } from './youtube/youtube.module';
import { PremiumModule } from './premium/premium.module';
import { PersonalizationModule } from './personalization/personalization.module';
import { SchedulerModule } from './scheduler/scheduler.module';
import { SecurityModule } from './security/security.module';

import { DevPanelModule } from './dev-panel/dev-panel.module';

@Module({
  imports: [
    DevPanelModule,
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      useFactory: (config: ConfigService) => ({
        type: 'postgres',
        host: config.get('POSTGRES_HOST', 'localhost'),
        port: config.get('POSTGRES_PORT', 5432),
        username: config.get('POSTGRES_USER', 'postgres'),
        password: config.get('POSTGRES_PASSWORD', 'postgres'),
        database: config.get('POSTGRES_DB', 'postgres'),
        autoLoadEntities: true,
        synchronize: true,
      }),
      inject: [ConfigService],
    }),
    CommonModule,
    DiscordModule,
    AuthModule,
    DashboardModule,
    ServerTemplatesModule,
    StoreModule,
    TemplatesModule,
    MessageConstructorModule,
    ReactionRolesModule,
    ServerStatsModule,
    LogsModule,
    UploadModule,
    GuildDataModule,
    WelcomeModule,
    GoalsModule,
    ModerationModule,
    TicketsModule,
    GiveawaysModule,
    PollsModule,
    BirthdaysModule,
    RecapModule,
    CustomCommandsModule,
    FeatureFlagsModule,
    PremiumModule,
    PersonalizationModule,
    SchedulerModule,
    SecurityModule,
    LevelingModule,
    TwitchModule,
    TikTokModule,
    YouTubeModule,
    KickModule,
    RetentionModule,
    NoticesModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
