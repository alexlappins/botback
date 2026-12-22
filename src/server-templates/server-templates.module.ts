import { StartHereService } from './start-here.service';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { LevelingModule } from '../leveling/leveling.module';
import { ServerStatsModule } from '../server-stats/server-stats.module';
import { GuildMessage } from '../guild-data/entities/guild-message.entity';
import { GuildReactionRole } from '../guild-data/entities/guild-reaction-role.entity';
import { ServerTemplate } from './entities/server-template.entity';
import { TemplateCategory } from './entities/template-category.entity';
import { TemplateChannel } from './entities/template-channel.entity';
import { TemplateLogChannel } from './entities/template-log-channel.entity';
import { TemplateMessage } from './entities/template-message.entity';
import { TemplateReactionRole } from './entities/template-reaction-role.entity';
import { TemplateCategoryGrant } from './entities/template-category-grant.entity';
import { TemplateEmoji } from './entities/template-emoji.entity';
import { TemplateRole } from './entities/template-role.entity';
import { TemplateSticker } from './entities/template-sticker.entity';
import { TemplateWelcomeVariant } from './entities/template-welcome-variant.entity';
import { TemplateGoodbyeVariant } from './entities/template-goodbye-variant.entity';
import { UserTemplateAccess } from './entities/user-template-access.entity';
import { WelcomeConfig } from '../welcome/entities/welcome-config.entity';
import { WelcomeTemplate } from '../welcome/entities/welcome-template.entity';
import { GoodbyeConfig } from '../welcome/entities/goodbye-config.entity';
import { GoodbyeTemplate } from '../welcome/entities/goodbye-template.entity';
import { NoCacheInterceptor } from './no-cache.interceptor';
import { TemplateAccessAdminController, TemplateAccessController } from './template-access.controller';
import { ServerTemplatesController } from './server-templates.controller';
import { TemplateVersion } from './entities/template-version.entity';
import { TemplateModulesInstaller } from './template-modules.installer';
import { TemplateInstallService } from './template-install.service';
import { TemplateValidationService } from './template-validation.service';
import { TemplateVersionsService } from './template-versions.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ServerTemplate,
      TemplateVersion,
      TemplateRole,
      TemplateCategory,
      TemplateChannel,
      TemplateMessage,
      TemplateReactionRole,
      TemplateLogChannel,
      TemplateEmoji,
      TemplateSticker,
      TemplateCategoryGrant,
      TemplateWelcomeVariant,
      TemplateGoodbyeVariant,
      UserTemplateAccess,
      GuildMessage,
      GuildReactionRole,
      WelcomeConfig,
      WelcomeTemplate,
      GoodbyeConfig,
      GoodbyeTemplate,
    ]),
    ServerStatsModule,
    LevelingModule,
  ],
  controllers: [ServerTemplatesController, TemplateAccessController, TemplateAccessAdminController],
  providers: [TemplateInstallService, StartHereService, NoCacheInterceptor, TemplateVersionsService, TemplateValidationService, TemplateModulesInstaller],
  exports: [TemplateInstallService, StartHereService, TemplateVersionsService, TemplateValidationService, TypeOrmModule],
})
export class ServerTemplatesModule {}
