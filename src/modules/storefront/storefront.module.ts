import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EmailModule } from '../email/email.module';
import { PaymentsModule } from '../payments/payments.module';
import { StockAlertsModule } from '../inventory/stock-alerts.module';
import { StorefrontAuthController } from './storefront-auth.controller';
import { StorefrontAuthService } from './storefront-auth.service';
import { AddressesController } from './addresses.controller';
import { AddressesService } from './addresses.service';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';
import { ContactController } from './contact.controller';
import { ContactService } from './contact.service';
import { BranchesController } from './branches.controller';
import { StorefrontPaymentsController } from './storefront-payments.controller';

@Module({
  imports: [AuthModule, EmailModule, PaymentsModule, StockAlertsModule],
  controllers: [
    StorefrontAuthController,
    AddressesController,
    OrdersController,
    ContactController,
    BranchesController,
    StorefrontPaymentsController,
  ],
  providers: [
    StorefrontAuthService,
    AddressesService,
    OrdersService,
    ContactService,
  ],
  exports: [OrdersService, ContactService],
})
export class StorefrontModule {}
