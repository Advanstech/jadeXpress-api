import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module';
import { StockAlertsService } from './stock-alerts.service';

// Standalone from InventoryModule so sales, storefront, refunds, suppliers
// and transfers can raise stock alerts without pulling in the whole inventory
// module (and its AI dependency).
@Module({
  imports: [RealtimeModule],
  providers: [StockAlertsService],
  exports: [StockAlertsService],
})
export class StockAlertsModule {}
