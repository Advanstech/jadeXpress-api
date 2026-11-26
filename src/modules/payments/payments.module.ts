import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { NgeniusService } from './ngenius.service';
import { PaymentIntentsService } from './payment-intents.service';

@Module({
  imports: [ConfigModule],
  controllers: [PaymentsController],
  providers: [PaymentsService, NgeniusService, PaymentIntentsService],
  exports: [PaymentsService, NgeniusService, PaymentIntentsService],
})
export class PaymentsModule {}
