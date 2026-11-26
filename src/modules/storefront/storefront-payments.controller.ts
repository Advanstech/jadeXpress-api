import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { Public } from '../../common/decorators/public.decorator';
import { PaymentIntentsService } from '../payments/payment-intents.service';

/**
 * Public view of the collection outlet's capability.
 *
 * The hosted pay page can only offer methods the bank provisioned on the
 * outlet, so the checkout must not promise a wallet the page cannot show.
 * `available: false` is authoritative; `available: null` means we have not
 * observed the outlet yet in this process — callers should keep their default.
 */
@ApiTags('storefront-payments')
@Controller('storefront/payment-methods')
export class StorefrontPaymentsController {
  constructor(
    private readonly intents: PaymentIntentsService,
    private readonly config: ConfigService,
  ) {}

  @Public()
  @Get()
  @ApiOperation({ summary: 'Tender types the bank outlet can actually take (public)' })
  list() {
    const caps = this.intents.capabilities();
    const families = caps?.methods ?? null;
    const card = families?.card ?? [];
    const wallets = families
      ? Object.entries(families)
          .filter(([family]) => family !== 'card')
          .flatMap(([, list]) => list)
      : [];

    return {
      // Which tender types the customer can pick at checkout.
      cardAvailable: families ? card.length > 0 : null,
      mobileMoneyAvailable: families ? wallets.length > 0 : null,
      cardSchemes: card,
      walletMethods: wallets,
      supportsPush: false,
      observedAt: caps?.observedAt ?? null,
      gateway: this.config.get<string>('payments.gateway') ?? 'ngenius',
    };
  }
}
