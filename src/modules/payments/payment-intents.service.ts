import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { and, desc, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import { randomBytes } from 'crypto';
import { DRIZZLE, DrizzleDB } from '../../database/database.module';
import { paymentIntents } from '../../database/schema';
import { NgeniusService } from './ngenius.service';
import type { CreateGatewayOrderInput, PaymentChannel } from './gateway.interface';

export type PaymentIntentRow = typeof paymentIntents.$inferSelect;
type Tx = Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];

export interface CreateIntentInput {
  channel: PaymentChannel;
  amountPesewas: number;
  storeId?: string;
  cashierId?: string;
  customerId?: string;
  storefrontOrderId?: string;
  payerPhone?: string;
  payerNetwork?: 'MTN' | 'Telecel' | 'AT';
  email?: string;
  description?: string;
  redirectUrl?: string;
  /** Where the pay page sends the payer when they abandon it. Falls back to redirectUrl. */
  cancelUrl?: string;
  /** Payer name/address — pre-fills the hosted page and enables wallet/APM eligibility. */
  customer?: CreateGatewayOrderInput['customer'];
  /** Human-readable reference (invoice/order number) for portal reconciliation. */
  merchantOrderReference?: string;
  /** How long the cashier/customer has to complete the prompt. */
  ttlMinutes?: number;
}

/** Notified when an intent reaches `captured` — orders module hooks in here. */
type CapturedHandler = (intent: PaymentIntentRow) => Promise<void>;

const OPEN_STATUSES = ['created', 'pending_customer', 'authorized'];

/** Gateway card network → a short, comparable uppercase label (VISA, MASTERCARD). */
export function normaliseCardScheme(raw?: string | null): string | null {
  const value = (raw ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
  return value ? value.slice(0, 30) : null;
}

@Injectable()
export class PaymentIntentsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PaymentIntentsService.name);
  private readonly capturedHandlers: CapturedHandler[] = [];
  private sweeper?: ReturnType<typeof setInterval>;

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly ngenius: NgeniusService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    // Reconcile intents the cashier/customer abandoned mid-transaction and
    // expire stale ones. This is what makes a closed browser tab recoverable.
    this.sweeper = setInterval(() => {
      void this.sweep().catch((err) =>
        this.logger.error(`Intent sweeper failed: ${err?.message ?? err}`),
      );
    }, 60_000);
    this.sweeper.unref?.();
  }

  onModuleDestroy() {
    if (this.sweeper) clearInterval(this.sweeper);
  }

  registerCapturedHandler(handler: CapturedHandler) {
    this.capturedHandlers.push(handler);
  }

  // ── Create ────────────────────────────────────────────────────────────────
  async create(input: CreateIntentInput) {
    if (!Number.isInteger(input.amountPesewas) || input.amountPesewas <= 0) {
      throw new BadRequestException('Payment amount must be a positive integer (pesewas)');
    }
    if (!input.storeId && !input.storefrontOrderId) {
      throw new BadRequestException('A payment intent must belong to a store or an order');
    }

    const reference = `PI-${Date.now()}-${randomBytes(4).toString('hex').toUpperCase()}`;
    const gatewayOrder = await this.ngenius.createOrder({
      reference,
      amountPesewas: input.amountPesewas,
      channel: input.channel,
      redirectUrl: input.redirectUrl,
      cancelUrl: input.cancelUrl,
      email: input.email,
      payerPhone: input.payerPhone,
      payerNetwork: input.payerNetwork,
      description: input.description,
      metadata: { storeId: input.storeId, storefrontOrderId: input.storefrontOrderId },
      customer: input.customer,
      merchantOrderReference: input.merchantOrderReference,
    });

    // Surface what the rail actually offered for this order — the only place
    // "is mobile money live on this outlet?" can be answered truthfully.
    if (gatewayOrder.availableMethods) {
      this.logger.log(
        `Rail ${this.ngenius.name} offered: ${JSON.stringify(gatewayOrder.availableMethods)}`,
      );
    }

    const ttlMinutes = input.ttlMinutes ?? 10;
    const [intent] = await this.db
      .insert(paymentIntents)
      .values({
        reference,
        gateway: this.ngenius.name,
        channel: input.channel,
        // Gateway accepted the order — the payer now has to authorise it.
        status: 'pending_customer',
        delivery: gatewayOrder.delivery,
        amountPesewas: input.amountPesewas,
        storeId: input.storeId,
        cashierId: input.cashierId,
        customerId: input.customerId,
        storefrontOrderId: input.storefrontOrderId,
        payerPhone: input.payerPhone,
        payerNetwork: input.payerNetwork,
        gatewayOrderRef: gatewayOrder.gatewayOrderRef,
        paymentUrl: gatewayOrder.paymentUrl,
        gatewayState: gatewayOrder.state,
        expiresAt: new Date(Date.now() + ttlMinutes * 60_000),
      })
      .returning();

    return intent;
  }

  // ── Read ────────────────────────────────────────────────────────────────
  /**
   * Method families the outlet is provisioned for, as last observed from an
   * order-create response. `null` until this process has created an order.
   */
  capabilities() {
    return this.ngenius.capabilities();
  }

  async getById(id: string, storeId?: string): Promise<PaymentIntentRow> {
    const [intent] = await this.db
      .select()
      .from(paymentIntents)
      .where(storeId ? and(eq(paymentIntents.id, id), eq(paymentIntents.storeId, storeId)) : eq(paymentIntents.id, id))
      .limit(1);
    if (!intent) throw new NotFoundException('Payment intent not found');
    return intent;
  }

  /** Poll the gateway and persist the result. Safe to call repeatedly. */
  async sync(id: string, storeId?: string): Promise<PaymentIntentRow> {
    const intent = await this.getById(id, storeId);

    // Captured is terminal — a replayed webhook or poll must be a no-op.
    if (intent.status === 'captured') return intent;
    if (!intent.gatewayOrderRef) return intent;

    const gateway = await this.ngenius.getStatus(intent.gatewayOrderRef);
    const cardScheme = normaliseCardScheme(gateway.cardScheme);
    const next = this.mapGatewayStatus(
      intent,
      gateway.status,
      gateway.rawState,
      gateway.amountMinor,
      cardScheme,
    );
    if (!next) {
      // Still pending — only refresh the raw state + expiry.
      if (intent.status === 'pending_customer' && this.isExpired(intent)) {
        return this.update(intent.id, {
          status: 'expired',
          gatewayState: gateway.rawState,
          ...(cardScheme && intent.cardScheme !== cardScheme ? { cardScheme } : {}),
        });
      }
      const patch: Partial<typeof paymentIntents.$inferInsert> = {};
      if (intent.gatewayState !== gateway.rawState) patch.gatewayState = gateway.rawState;
      // The network is reported on the captured card entry; keep it as soon as
      // the gateway tells us, so a captured intent never loses its brand.
      if (cardScheme && intent.cardScheme !== cardScheme) patch.cardScheme = cardScheme;
      if (Object.keys(patch).length > 0) {
        return this.update(intent.id, { ...patch, updatedAt: new Date() });
      }
      return intent;
    }

    const updated = await this.update(intent.id, next);
    if (updated.status === 'captured' && intent.status !== 'captured') {
      await this.emitCaptured(updated);
    }
    return updated;
  }

  async cancel(id: string, storeId: string): Promise<PaymentIntentRow> {
    const intent = await this.getById(id, storeId);
    if (intent.status === 'captured') {
      throw new BadRequestException('Payment already captured — refund it instead');
    }
    if (!OPEN_STATUSES.includes(intent.status)) return intent;
    const cancelled = await this.update(intent.id, { status: 'cancelled' });
    // Close it at the bank too, otherwise the pay link stays payable and an
    // abandoned order could still be charged after the cashier moved on.
    await this.closeAtGateway(intent.gatewayOrderRef);
    return cancelled;
  }

  /** Best-effort gateway close — our own state change must never depend on it. */
  private async closeAtGateway(gatewayOrderRef: string | null) {
    if (!gatewayOrderRef) return;
    try {
      const closed = await this.ngenius.cancelOrder?.(gatewayOrderRef);
      if (closed === false) {
        // Normal when the payer already submitted details — the gateway will
        // expire it, and a capture is still caught by sync/webhook.
        this.logger.warn(`Gateway did not close order ${gatewayOrderRef}; leaving it to expire`);
      }
    } catch (err: any) {
      this.logger.warn(`Gateway close failed for ${gatewayOrderRef}: ${err?.message ?? err}`);
    }
  }

  async findByStorefrontOrder(orderId: string): Promise<PaymentIntentRow | null> {
    const [intent] = await this.db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.storefrontOrderId, orderId))
      .orderBy(sql`${paymentIntents.createdAt} desc`)
      .limit(1);
    return intent ?? null;
  }

  /** Called by the storefront return page — verifies with the bank, then reports. */
  async syncForStorefrontOrder(orderId: string) {
    const intent = await this.findByStorefrontOrder(orderId);
    if (!intent) return null;
    return this.sync(intent.id);
  }

  async findByGatewayRef(gatewayOrderRef: string): Promise<PaymentIntentRow | null> {
    const [intent] = await this.db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.gatewayOrderRef, gatewayOrderRef))
      .limit(1);
    return intent ?? null;
  }

  // ── Recovery ──────────────────────────────────────────────────────────────
  /**
   * Captured money with no sale attached: the customer paid but the till lost
   * the connection before `POST /sales` landed, the browser died, or the
   * dialog was abandoned a moment too late. The collection is real, so the
   * till must be able to finish that sale instead of charging the customer
   * twice. `consumeForSale` still guards the binding, so two tills racing for
   * the same intent cannot both succeed.
   */
  async findRecoverable(args: {
    storeId: string;
    amountPesewas?: number;
    channel?: PaymentChannel;
    lookbackHours?: number;
    limit?: number;
  }): Promise<PaymentIntentRow[]> {
    const since = new Date(Date.now() - (args.lookbackHours ?? 24) * 60 * 60 * 1000);
    const conditions = [
      eq(paymentIntents.storeId, args.storeId),
      eq(paymentIntents.status, 'captured'),
      isNull(paymentIntents.saleId),
      gte(paymentIntents.capturedAt, since),
    ];
    // Exact amount only: a larger capture belongs to a different bill (or a
    // different customer) and binding it here would misstate the sale.
    if (args.amountPesewas != null) {
      conditions.push(eq(paymentIntents.amountPesewas, args.amountPesewas));
    }
    if (args.channel) conditions.push(eq(paymentIntents.channel, args.channel));

    return this.db
      .select()
      .from(paymentIntents)
      .where(and(...conditions))
      .orderBy(desc(paymentIntents.capturedAt))
      .limit(Math.min(Math.max(args.limit ?? 5, 1), 20));
  }

  // ── Consume (sale completion gate) ────────────────────────────────────────
  /**
   * Bind a captured intent to a sale. Runs inside the sale transaction and is
   * conditional, so a second sale (or an offline re-sync) can never reuse it.
   * Throws when the intent is unpaid, belongs to another store, or underpays.
   */
  async consumeForSale(
    tx: Tx,
    args: { intentId: string; saleId: string; storeId: string; amountPesewas: number },
  ): Promise<PaymentIntentRow> {
    const rows = await tx
      .update(paymentIntents)
      .set({ saleId: args.saleId, updatedAt: new Date() })
      .where(
        and(
          eq(paymentIntents.id, args.intentId),
          eq(paymentIntents.storeId, args.storeId),
          eq(paymentIntents.status, 'captured'),
          isNull(paymentIntents.saleId),
        ),
      )
      .returning();

    const intent = rows[0];
    if (!intent) {
      throw new BadRequestException(
        'Payment not confirmed by the gateway — ask the customer to approve the prompt first',
      );
    }
    if (intent.amountPesewas < args.amountPesewas) {
      throw new BadRequestException(
        `Gateway collected ${intent.amountPesewas} pesewas but the sale total is ${args.amountPesewas}`,
      );
    }
    return intent;
  }

  // ── Sweeper ───────────────────────────────────────────────────────────────
  private async sweep() {
    const now = new Date();

    // 1. Expire abandoned prompts (conservative: only past the TTL).
    const expiring = await this.db
      .select({ id: paymentIntents.id, gatewayOrderRef: paymentIntents.gatewayOrderRef })
      .from(paymentIntents)
      .where(
        and(
          inArray(paymentIntents.status, ['created', 'pending_customer']),
          lt(paymentIntents.expiresAt, now),
        ),
      );
    if (expiring.length) {
      await this.db
        .update(paymentIntents)
        .set({ status: 'expired', updatedAt: now })
        .where(
          inArray(
            paymentIntents.id,
            expiring.map((row) => row.id),
          ),
        );
      // Close the pay links at the bank as well: an expired link must not be
      // payable, and stale OPEN orders clutter the merchant portal.
      for (const row of expiring) await this.closeAtGateway(row.gatewayOrderRef);
    }

    // 2. Re-poll recent open/expired intents — catches "customer paid but the
    //    tab closed" and late captures after our TTL.
    const windowStart = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const stale = await this.db
      .select({ id: paymentIntents.id })
      .from(paymentIntents)
      .where(
        and(
          inArray(paymentIntents.status, ['pending_customer', 'authorized', 'expired']),
          sql`${paymentIntents.createdAt} > ${windowStart.toISOString()}`,
        ),
      )
      .limit(20);

    for (const row of stale) {
      try {
        await this.sync(row.id);
      } catch (err: any) {
        this.logger.warn(`Could not sync intent ${row.id}: ${err?.message ?? err}`);
      }
    }
  }

  // ── Internals ─────────────────────────────────────────────────────────────
  private isExpired(intent: PaymentIntentRow) {
    return !!intent.expiresAt && intent.expiresAt.getTime() < Date.now();
  }

  private mapGatewayStatus(
    intent: PaymentIntentRow,
    status: 'captured' | 'authorized' | 'pending' | 'failed',
    rawState: string,
    amountMinor?: number,
    cardScheme?: string | null,
  ): Partial<typeof paymentIntents.$inferInsert> | null {
    if (status === 'captured') {
      // Guard against a partial collection being treated as paid in full.
      if (amountMinor != null && amountMinor < intent.amountPesewas) {
        return {
          status: 'failed',
          gatewayState: rawState,
          failureReason: `Amount mismatch: gateway ${amountMinor} < intent ${intent.amountPesewas}`,
          updatedAt: new Date(),
        };
      }
      return {
        status: 'captured',
        gatewayState: rawState,
        ...(cardScheme ? { cardScheme } : {}),
        capturedAt: new Date(),
        failureReason: null,
        updatedAt: new Date(),
      };
    }
    if (status === 'authorized') {
      return {
        status: 'authorized',
        gatewayState: rawState,
        ...(cardScheme ? { cardScheme } : {}),
        updatedAt: new Date(),
      };
    }
    if (status === 'failed') {
      return {
        status: 'failed',
        gatewayState: rawState,
        failureReason: rawState,
        updatedAt: new Date(),
      };
    }
    return null;
  }

  private async update(id: string, patch: Partial<typeof paymentIntents.$inferInsert>) {
    const [row] = await this.db
      .update(paymentIntents)
      .set(patch)
      .where(eq(paymentIntents.id, id))
      .returning();
    return row;
  }

  private async emitCaptured(intent: PaymentIntentRow) {
    for (const handler of this.capturedHandlers) {
      try {
        await handler(intent);
      } catch (err: any) {
        this.logger.error(
          `Captured handler failed for intent ${intent.reference}: ${err?.message ?? err}`,
        );
      }
    }
  }
}
