import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { Public } from '../../common/decorators/public.decorator';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { InitializePaystackDto } from './dto/initialize-paystack.dto';
import { InitializeNgeniusDto, InitializeNgeniusSchema } from './dto/initialize-ngenius.dto';
import { PaymentsService } from './payments.service';
import { NgeniusService } from './ngenius.service';
import { PaymentIntentsService } from './payment-intents.service';

const CreateIntentSchema = z.object({
  channel: z.enum(['card', 'momo']),
  amountPesewas: z.number().int().positive(),
  customerId: z.string().uuid().optional(),
  // Collected for the receipt/audit trail; the hosted page asks again for push
  phone: z.string().min(9).max(15).optional(),
  network: z.enum(['MTN', 'Telecel', 'AT']).optional(),
  email: z.string().email().optional(),
  label: z.string().max(120).optional(),
});

type CreateIntentDto = z.infer<typeof CreateIntentSchema>;

@ApiTags('payments')
@ApiBearerAuth()
@Controller('payments')
export class PaymentsController {
  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly ngeniusService: NgeniusService,
    private readonly intents: PaymentIntentsService,
    private readonly config: ConfigService,
  ) {}

  // ── Paystack (legacy storefront card rail) ────────────────────────────────
  @Public()
  @Post('paystack/initialize')
  @ApiOperation({ summary: 'Initialize a legacy Paystack checkout (public)' })
  async initializePaystack(@Body() dto: InitializePaystackDto) {
    return this.paymentsService.initializePaystack(dto);
  }

  @Public()
  @Get('paystack/verify/:reference')
  @ApiOperation({ summary: 'Verify a legacy Paystack payment reference (public)' })
  async verifyPaystack(@Param('reference') reference: string) {
    return this.paymentsService.verifyPaystack(reference);
  }

  @Public()
  @Get('paystack/key')
  @ApiOperation({ summary: 'Paystack public key for legacy storefront checkout (public)' })
  getPaystackPublicKey() {
    return { publicKey: this.config.get('payments.paystackPublicKey') };
  }

  // ── Payment intents — POS checkout (staff-authenticated) ──────────────────
  /**
   * Start a collection. Returns the hosted-page link plus how the payer must
   * be prompted (`delivery`): with the current Stanbic outlet that is always
   * `redirect` — the wallet/card choice and the PIN prompt happen on the
   * bank's page. The POS renders a QR + "send link" while it polls.
   */
  @Post('intents')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a payment intent (POS MoMo/card collection)' })
  async createIntent(
    @Body(new ZodValidationPipe(CreateIntentSchema)) dto: CreateIntentDto,
    @CurrentUser() user: JwtPayload,
  ) {
    // A till collection returns to the POS, not the storefront checkout — the
    // sale is being rung up at the counter, so the payer's phone must land on a
    // page that says "hand the phone back". Both URLs come from configuration.
    const posUrl = this.config.get<string>('pos.appUrl') ?? 'https://pos.jadexpressgh.com';
    const intent = await this.intents.create({
      channel: dto.channel,
      amountPesewas: dto.amountPesewas,
      storeId: user.storeId,
      cashierId: user.sub,
      customerId: dto.customerId,
      payerPhone: dto.phone,
      payerNetwork: dto.network,
      email: dto.email,
      description: dto.label,
      merchantOrderReference: dto.label,
      customer: { email: dto.email, phone: dto.phone },
      redirectUrl: `${posUrl}/pay/complete`,
      cancelUrl: `${posUrl}/pay/complete?status=cancelled`,
    });

    return this.present(intent);
  }

  /**
   * What the collection outlet can actually take right now. Populated from the
   * last order-create response — the gateway's `paymentMethods` block is the
   * only authoritative answer to "is mobile money live?" (the paypage can only
   * display methods the bank configured for this outlet).
   */
  @Get('gateway/capabilities')
  @ApiOperation({ summary: 'Payment methods the outlet is provisioned for' })
  @ApiQuery({
    name: 'probe',
    required: false,
    type: Boolean,
    description: 'Ask the bank directly (creates and cancels a GHS 1.00 probe order)',
  })
  async gatewayCapabilities(@Query('probe') probe?: string) {
    // `?probe=true` asks the bank directly (GHS 1.00 order, read methods, then
    // cancel it) instead of relying on the last payment that happened.
    const caps =
      probe === 'true'
        ? await this.ngeniusService.probeCapabilities()
        : this.ngeniusService.capabilities();
    const outlet = this.config.get<string>('payments.ngenius.outletReference');
    const families = caps?.methods ?? null;
    const walletMethods = families
      ? Object.entries(families)
          .filter(([family]) => family !== 'card')
          .flatMap(([, list]) => list)
      : [];
    return {
      gateway: this.ngeniusService.name,
      outlet,
      supportsPush: this.ngeniusService.supportsPush('momo'),
      methods: families,
      mobileMoneyAvailable: walletMethods.length > 0,
      // Where a hosted payment link may live. The POS refuses to open a link
      // on any other host, so card/MoMo collection always ends at the bank.
      paymentHosts: this.ngeniusService.allowedPayHosts(),
      observedAt: caps?.observedAt ?? null,
      note: families
        ? null
        : 'No order has been created since the API started — create one to observe the outlet configuration.',
    };
  }

  /**
   * Captured payments this branch still owes a sale for. A till whose sale POST
   * failed (or died) after the customer had already paid asks this before it
   * starts a new collection, so nobody is charged twice. Declared before
   * `intents/:id` — that route parses a UUID and would reject this path.
   */
  @Get('intents/recoverable')
  @ApiOperation({ summary: 'Captured intents with no sale attached (lost-connection recovery)' })
  @ApiQuery({ name: 'amountPesewas', required: false, type: Number })
  @ApiQuery({ name: 'channel', required: false, enum: ['card', 'momo'] })
  async recoverableIntents(
    @CurrentUser() user: JwtPayload,
    @Query('amountPesewas') amountPesewas?: string,
    @Query('channel') channel?: string,
  ) {
    const parsed = amountPesewas ? Number(amountPesewas) : NaN;
    const rows = await this.intents.findRecoverable({
      storeId: user.storeId,
      // Only offer an intent that covers the bill it is being offered for.
      amountPesewas: Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined,
      channel: channel === 'card' || channel === 'momo' ? channel : undefined,
    });
    return { intents: rows.map((row) => this.present(row)) };
  }

  /** Poll target for the POS "awaiting customer approval" modal. */
  @Get('intents/:id')
  @ApiOperation({ summary: 'Payment intent status (re-verifies with the gateway)' })
  @ApiQuery({
    name: 'refresh',
    required: false,
    type: Boolean,
    description: 'Set false to read the stored intent without re-verifying with the gateway',
  })
  async getIntent(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
    @Query('refresh') refresh?: string,
  ) {
    const intent =
      refresh === 'false'
        ? await this.intents.getById(id, user.storeId)
        : await this.intents.sync(id, user.storeId);
    return this.present(intent);
  }

  @Post('intents/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Abandon a payment intent (cashier switched tender)' })
  async cancelIntent(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: JwtPayload) {
    return this.present(await this.intents.cancel(id, user.storeId));
  }

  // ── N-Genius (Network International) ─────────────────────────────────────
  // Staff-only. These are the low-level escape hatches (a one-off payment link
  // from the admin console); the checkout path is `POST /payments/intents`,
  // which owns the intent record the sale is gated on.
  @Post('ngenius/initialize')
  @ApiOperation({ summary: 'Create a low-level N-Genius order/link (staff-only escape hatch)' })
  async initializeNgenius(
    @Body(new ZodValidationPipe(InitializeNgeniusSchema)) dto: InitializeNgeniusDto,
  ) {
    return this.ngeniusService.initializePayment(dto);
  }

  @Get('ngenius/status')
  @ApiOperation({ summary: 'Read a low-level N-Genius order status (staff-only)' })
  @ApiQuery({ name: 'order', required: true, type: String, description: 'N-Genius order reference' })
  async ngeniusStatus(@Query('order') order: string) {
    return this.ngeniusService.getOrderStatus(order);
  }

  /**
   * Gateway callback. The body is never trusted — the referenced intent is
   * re-verified through the reporting API, which is also what marks a
   * storefront order paid if the customer closed the tab.
   */
  @Public()
  @Post('ngenius/webhook')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'N-Genius webhook receiver (re-verifies the referenced intent; body never trusted)' })
  async ngeniusWebhook(
    @Req() req: any,
    @Body() payload: any,
    @Headers('x-ngenius-signature') signature?: string,
  ) {
    const secret = this.config.get<string>('payments.ngenius.webhookSecret');
    if (secret) {
      // rawBody is enabled in main.ts — required for an exact HMAC match.
      const rawBody = req?.rawBody ?? JSON.stringify(payload);
      if (!this.paymentsService.verifyHmacSignature(rawBody, signature, secret)) {
        return { status: 'rejected', message: 'Invalid signature' };
      }
    }

    const reference = this.ngeniusService.extractWebhookReference(payload);
    if (!reference) return { status: 'ignored', message: 'No order reference' };

    const intent = await this.intents.findByGatewayRef(reference);
    if (!intent) return { status: 'ignored', message: 'Unknown order reference' };

    const synced = await this.intents.sync(intent.id);
    return { status: 'received', intentStatus: synced.status };
  }

  private present(intent: Awaited<ReturnType<PaymentIntentsService['create']>>) {
    return {
      id: intent.id,
      reference: intent.reference,
      status: intent.status,
      channel: intent.channel,
      delivery: intent.delivery,
      amountPesewas: intent.amountPesewas,
      currencyCode: intent.currencyCode,
      paymentUrl: intent.paymentUrl,
      // Needed for support/reconciliation against the bank's reporting portal.
      gatewayOrderRef: intent.gatewayOrderRef,
      payerPhone: intent.payerPhone,
      payerNetwork: intent.payerNetwork,
      gatewayState: intent.gatewayState,
      failureReason: intent.failureReason,
      expiresAt: intent.expiresAt,
      capturedAt: intent.capturedAt,
    };
  }
}
