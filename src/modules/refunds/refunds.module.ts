import { Module } from '@nestjs/common';
import { RefundsController } from './refunds.controller';
import { RefundsService } from './refunds.service';
import { RealtimeModule } from '../realtime/realtime.module';
import { StockAlertsModule } from '../inventory/stock-alerts.module';

@Module({
  imports: [RealtimeModule, StockAlertsModule],
  controllers: [RefundsController],
  providers: [RefundsService],
  exports: [RefundsService],
})
export class RefundsModule {}
