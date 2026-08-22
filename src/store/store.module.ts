import { forwardRef, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ServerTemplatesModule } from '../server-templates/server-templates.module';
import { ServerTemplate } from '../server-templates/entities/server-template.entity';
import { UserTemplateAccess } from '../server-templates/entities/user-template-access.entity';
import { PendingInstall } from './entities/pending-install.entity';
import { PromoCode } from './entities/promo-code.entity';
import { Purchase } from './entities/purchase.entity';
import { StoreTemplate } from './entities/store-template.entity';
import { InstallFlowService } from './install-flow.service';
import { PremiumPayment } from '../premium/entities/premium-payment.entity';
import { DevPanelModule } from '../dev-panel/dev-panel.module';
import { AdminSalesController } from './admin-sales.controller';
import { AdminStoreController, StoreController } from './store.controller';
import { PromoCodesService } from './promo-codes.service';
import { StoreService } from './store.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      StoreTemplate,
      Purchase,
      PendingInstall,
      ServerTemplate,
      UserTemplateAccess,
      // Sales view joins shop orders with the premium ledger.
      PremiumPayment,
      PromoCode,
    ]),
    ServerTemplatesModule,
    // Shop events feed the dev dashboard (stage 2).
    forwardRef(() => DevPanelModule),
  ],
  controllers: [StoreController, AdminStoreController, AdminSalesController],
  providers: [StoreService, InstallFlowService, PromoCodesService],
  exports: [StoreService, PromoCodesService, TypeOrmModule],
})
export class StoreModule {}

