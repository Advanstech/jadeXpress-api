import { Injectable, Inject, NotFoundException, BadRequestException, ConflictException, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq, and, or, desc, inArray, gte, ne, sql } from 'drizzle-orm';
import { DRIZZLE, DrizzleDB } from '../../database/database.module';
import {
  storefrontOrders,
  storefrontOrderItems,
  products,
  stockItems,
  stockBatches,
  stockMovements,
  ledgerEntries,
  organisation,
  staffProfile,
} from '../../database/schema';
import type { CreateOrderDto, UpdateOrderStatusDto } from './dto/order.dto';
import { resolveStorefrontStoreId } from '../../common/utils/storefront-store';
import { canViewAllStaffWork } from '../../common/utils/branch-scope';
import { EmailService } from '../email/email.service';
import { PaymentsService } from '../payments/payments.service';
import { NgeniusService } from '../payments/ngenius.service';
import { PaymentIntentsService } from '../payments/payment-intents.service';
import { StockAlertsService } from '../inventory/stock-alerts.service';

/** The claims needed to scope storefront orders for a customer or staff token. */
export interface OrderViewer {
  sub: string;
  role?: string | null;
  /** Storefront JWT audience: `customer` or `staff`. */
  type?: string | null;
}

@Injectable()
export class OrdersService implements OnModuleInit {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly email: EmailService,
    private readonly payments: PaymentsService,
    private readonly ngenius: NgeniusService,
    private readonly intents: PaymentIntentsService,
    private readonly config: ConfigService,
    private readonly stockAlerts: StockAlertsService,
  ) {}

  /**
   * Gateway reconciliation: when an intent is captured (webhook or sweeper),
   * confirm the matching storefront order without the customer's browser being
   * involved. `markPaid` re-verifies with the bank and is idempotent.
   */
  onModuleInit() {
    this.intents.registerCapturedHandler(async (intent) => {
      if (!intent.storefrontOrderId || !intent.gatewayOrderRef) return;
      await this.markPaid(
        intent.storefrontOrderId,
        intent.gatewayOrderRef,
        'ngenius',
        intent.channel === 'momo' ? 'momo' : 'card',
      );
    });
  }

  private generateOrderNumber() {
    const now = new Date();
    const stamp = now.toISOString().slice(2, 10).replace(/-/g, '');
    const rand = Math.floor(1000 + Math.random() * 9000);
    return `JX-${stamp}-${rand}`;
  }

  // The physical store that fulfils online orders and whose stock pool the
  // storefront sells from. Shared with the public catalogue (inventory service)
  // so "in stock on the site" and "can be reserved at checkout" can never
  // disagree again. Order of preference lives in resolveStorefrontStoreId().
  private async resolveFulfilmentStoreId(): Promise<string> {
    const storeId = await resolveStorefrontStoreId(this.db, this.config);
    if (!storeId) {
      throw new BadRequestException('No active store configured to fulfil online orders');
    }
    return storeId;
  }

  /**
   * Public storefront origin. Must stay a public http(s) URL: the gateway
   * rejects a localhost return url with 422 `invalidRedirectUrl`.
   */
  private storefrontUrl(): string {
    return (this.config.get<string>('storefront.appUrl') ?? 'http://localhost:3000').replace(/\/$/, '');
  }

  /** Absolute tracking link — the number and email are already known at capture. */
  private trackUrl(orderNumber: string, email: string | null): string {
    const base = `${this.storefrontUrl()}/track-order`;
    if (!email) return base;
    return `${base}?order=${encodeURIComponent(orderNumber)}&email=${encodeURIComponent(email)}`;
  }

  async createOrder(customerId: string | null, dto: CreateOrderDto, staffId?: string | null) {
    const storeId = await this.resolveFulfilmentStoreId();
    const orderNumber = this.generateOrderNumber();
    const now = new Date().toISOString();

    const order = await this.db.transaction(async (tx) => {
      // SECURITY: resolve prices & names server-side from the products table —
      // client-sent prices are never trusted (prevents price tampering at checkout).
      const productIds = dto.items.filter((i) => i.productId).map((i) => i.productId!);
      const rows = productIds.length
        ? await tx
            .select({
              id: products.id,
              name: products.name,
              sellingPricePesewas: products.sellingPricePesewas,
              status: products.status,
            })
            .from(products)
            .where(inArray(products.id, productIds))
        : [];
      const productMap = new Map(rows.map((r) => [r.id, r]));

      const resolvedItems = dto.items.map((item) => {
        if (!item.productId) return item; // custom line — keep client data
        const product = productMap.get(item.productId);
        if (!product || product.status !== 'active') {
          throw new BadRequestException(`${item.name} is no longer available`);
        }
        return { ...item, name: product.name, price: product.sellingPricePesewas };
      });

      // ── Stock reservation (same pattern as POS sales) ─────────────────
      // Aggregate per product so duplicate lines validate against combined
      // demand, then lock the stock rows before reading levels.
      const qtyByProduct = new Map<string, number>();
      for (const item of resolvedItems) {
        if (!item.productId) continue;
        qtyByProduct.set(item.productId, (qtyByProduct.get(item.productId) ?? 0) + item.quantity);
      }

      const stockMap = new Map<string, typeof stockItems.$inferSelect>();
      if (qtyByProduct.size > 0) {
        const locked = await tx
          .select()
          .from(stockItems)
          .where(and(inArray(stockItems.productId, [...qtyByProduct.keys()]), eq(stockItems.storeId, storeId)))
          .for('update');
        for (const row of locked) stockMap.set(row.productId, row);

        for (const [productId, totalQty] of qtyByProduct) {
          const stockItem = stockMap.get(productId);
          const name = productMap.get(productId)?.name ?? 'An item';
          if (!stockItem || stockItem.quantityOnHand < totalQty) {
            const available = stockItem?.quantityOnHand ?? 0;
            throw new ConflictException(
              available <= 0
                ? `${name} is out of stock`
                : `Only ${available} left in stock for ${name}`,
            );
          }
        }
      }

      const subtotalPesewas = resolvedItems.reduce((sum, i) => sum + i.price * i.quantity, 0);
      const totalPesewas = subtotalPesewas + dto.shippingFeePesewas;
      const isCash = dto.paymentMethod === 'cash';
      const timeline = isCash
        ? [
            { status: 'pending', note: 'Order placed', createdAt: now },
            {
              status: 'processing',
              note: 'Cash on delivery — pay the courier when your order arrives',
              createdAt: now,
            },
          ]
        : [{ status: 'pending', note: 'Order placed', createdAt: now }];

      const [order] = await tx
        .insert(storefrontOrders)
        .values({
          orderNumber,
          customerId: customerId ?? undefined,
          createdByStaffId: staffId ?? undefined,
          storeId,
          email: dto.email.toLowerCase(),
          subtotalPesewas,
          shippingFeePesewas: dto.shippingFeePesewas,
          totalPesewas,
          shippingAddress: dto.shippingAddress,
          paymentGateway: isCash ? null : dto.paymentGateway,
          paymentMethod: dto.paymentMethod,
          paymentReference: dto.paymentReference,
          notes: dto.notes,
          // A cash-on-delivery order is confirmed at placement — there is no
          // payment step to wait for, only the cash to collect on arrival.
          status: isCash ? 'processing' : 'pending',
          timeline,
        })
        .returning();

      await tx.insert(storefrontOrderItems).values(
        resolvedItems.map((item) => ({
          orderId: order.id,
          productId: item.productId,
          name: item.name,
          pricePesewas: item.price,
          quantity: item.quantity,
          image: item.image,
        })),
      );

      // Cost price from latest active batch — mirrors POS movement audit data.
      const costPriceMap = new Map<string, number | null>();
      if (qtyByProduct.size > 0) {
        const latestBatches = await tx
          .select({ productId: stockBatches.productId, costPricePesewas: stockBatches.costPricePesewas })
          .from(stockBatches)
          .where(and(
            inArray(stockBatches.productId, [...qtyByProduct.keys()]),
            eq(stockBatches.storeId, storeId),
            eq(stockBatches.isActive, true),
          ))
          .orderBy(desc(stockBatches.receivedAt));
        for (const b of latestBatches) {
          if (!costPriceMap.has(b.productId)) costPriceMap.set(b.productId, b.costPricePesewas);
        }
      }

      // Stock movements — running balance so duplicate lines get correct
      // before/after quantities in the audit trail.
      const movementInserts: any[] = [];
      const runningQty = new Map<string, number>();
      for (const item of resolvedItems) {
        if (!item.productId) continue;
        const stockItem = stockMap.get(item.productId)!;
        const qtyBefore = runningQty.get(item.productId) ?? stockItem.quantityOnHand;
        const qtyAfter = qtyBefore - item.quantity;
        runningQty.set(item.productId, qtyAfter);
        movementInserts.push({
          productId: item.productId,
          storeId,
          type: 'sale_out' as const,
          quantityChange: -item.quantity,
          quantityBefore: qtyBefore,
          quantityAfter: qtyAfter,
          referenceType: 'storefront_order',
          referenceId: order.id,
          costPricePesewas: costPriceMap.get(item.productId) ?? null,
        });
      }
      if (movementInserts.length > 0) {
        await tx.insert(stockMovements).values(movementInserts);
      }

      // Atomic guarded decrements — the gte clause is the last line of defence
      // against oversell if a concurrent POS sale slips past validation.
      await Promise.all(
        [...qtyByProduct.entries()].map(([productId, totalQty]) =>
          tx
            .update(stockItems)
            .set({ quantityOnHand: sql`${stockItems.quantityOnHand} - ${totalQty}`, lastMovementAt: new Date(), updatedAt: new Date() })
            .where(and(
              eq(stockItems.productId, productId),
              eq(stockItems.storeId, storeId),
              gte(stockItems.quantityOnHand, totalQty),
            )),
        ),
      );

      return order;
    });

    // Online orders reserve stock from the fulfilment store — check the shelf
    // level and alert managers if this order pushed anything under its reorder
    // point (before any confirmation email is sent).
    await this.stockAlerts.evaluateProducts(
      dto.items.filter((i) => i.productId).map((i) => i.productId!),
      storeId,
    );

    // No email here for online orders: an order only counts as confirmed once
    // the money has actually arrived, so the confirmation is sent from markPaid
    // (return-page poll, gateway webhook or the intents sweeper). markPaid is
    // conditional + idempotent, so it fires exactly once per order.
    //
    // Cash on delivery is the exception: nothing is charged online, so the
    // order is confirmed now and the customer gets the pay-on-delivery note
    // straight away. The later "cash collected" flip does not email again.
    if (dto.paymentMethod === 'cash') {
      const full = await this.getOrderById(order.id);
      this.email
        .sendOrderConfirmation({
          to: full.email,
          orderNumber: full.orderNumber,
          items: full.items.map((i) => ({
            name: i.name,
            quantity: i.quantity,
            pricePesewas: i.pricePesewas,
          })),
          subtotalPesewas: full.subtotalPesewas,
          shippingFeePesewas: full.shippingFeePesewas,
          totalPesewas: full.totalPesewas,
          payOnDelivery: true,
          paymentMethod: 'cash',
          trackUrl: this.trackUrl(full.orderNumber, full.email),
          shippingAddress: (full.shippingAddress ?? {}) as any,
        })
        .catch((err) => console.error('Failed to send cash order confirmation email', err));
      return full;
    }
    return this.getOrderById(order.id);
  }

  async markPaid(orderId: string, reference: string, gateway: string, method?: string) {
    const [order] = await this.db
      .select()
      .from(storefrontOrders)
      .where(eq(storefrontOrders.id, orderId))
      .limit(1);
    if (!order) throw new NotFoundException('Order not found');

    // Idempotent — replaying a successful webhook/callback is a no-op
    if (order.paymentStatus === 'paid') return order;

    // SECURITY: only verified gateways can be auto-confirmed, and only after
    // the gateway itself confirms the reference. 'ngenius' verifies the order
    // state via the reporting API; anything else requires manual confirmation.
    if (
      !reference ||
      (gateway !== 'paystack' && gateway !== 'ngenius')
    ) {
      throw new BadRequestException(
        'This payment method requires manual confirmation by our team',
      );
    }

    if (gateway === 'paystack') {
      const verification = await this.payments.verifyPaystack(reference);
      if (verification.status !== 'success') {
        throw new BadRequestException('Payment has not been completed');
      }
      if (verification.amount < order.totalPesewas) {
        throw new BadRequestException('Payment amount does not match the order total');
      }
    } else if (gateway === 'ngenius') {
      // reference = N-Genius order UUID (from /payments/ngenius/initialize)
      const status = await this.ngenius.getOrderStatus(reference);
      const paid = ['PURCHASED', 'CAPTURED', 'COMPLETED', 'AUTHORIZED'];
      if (!paid.includes(status.state)) {
        throw new BadRequestException(
          `N-Genius payment not completed (state: ${status.state})`,
        );
      }
      if (status.amount != null && status.amount < order.totalPesewas) {
        throw new BadRequestException('Payment amount does not match the order total');
      }
    }

    return this.finalizePaid(order, {
      reference,
      gateway,
      method,
      note: 'Payment confirmed',
      // Only the caller that actually flips the order to paid sends the email —
      // a replayed webhook or a second poll sees `updated === null` and stays quiet.
      sendConfirmation: true,
    });
  }

  /**
   * Staff records the cash collected on a cash-on-delivery order. Only a cash
   * order can use this path — gateway orders are confirmed by the bank, never
   * by a button — and the same conditional update keeps it idempotent.
   */
  async markCashCollected(orderId: string) {
    const [order] = await this.db
      .select()
      .from(storefrontOrders)
      .where(eq(storefrontOrders.id, orderId))
      .limit(1);
    if (!order) throw new NotFoundException('Order not found');
    if (order.paymentMethod !== 'cash') {
      throw new BadRequestException('This order is not a cash-on-delivery order');
    }
    if (order.status === 'cancelled') {
      throw new BadRequestException('Cancelled orders cannot be marked as paid');
    }
    if (order.paymentStatus === 'paid') return this.getOrderById(orderId);

    return this.finalizePaid(order, {
      reference: `CASH-${order.orderNumber}`,
      gateway: 'cash',
      method: 'cash',
      note: 'Cash payment collected',
      // The customer already received the pay-on-delivery confirmation when
      // the order was placed — collecting the cash does not email again.
      sendConfirmation: false,
    });
  }

  private async finalizePaid(
    order: typeof storefrontOrders.$inferSelect,
    opts: {
      reference: string;
      gateway: string;
      method?: string;
      note: string;
      sendConfirmation: boolean;
    },
  ) {
    const now = new Date().toISOString();
    const orderId = order.id;
    const timeline = [
      ...(order.timeline ?? []),
      { status: 'processing', note: opts.note, createdAt: now },
    ];

    const updated = await this.db.transaction(async (tx) => {
      // Conditional update — a concurrent confirmation turns this into a
      // no-op instead of double-writing the ledger entry.
      const [row] = await tx
        .update(storefrontOrders)
        .set({
          paymentStatus: 'paid',
          paymentReference: opts.reference,
          paymentGateway: opts.gateway,
          paymentMethod: opts.method,
          status: 'processing',
          timeline,
          updatedAt: new Date(),
        })
        .where(and(eq(storefrontOrders.id, orderId), ne(storefrontOrders.paymentStatus, 'paid')))
        .returning();
      if (!row) return null;

      // Revenue ledger — brings online sales into accounting/cash-flow.
      // Prices are tax-inclusive, same model as POS: extract VAT + levies
      // from the merchandise subtotal (shipping fee is not taxed here).
      const [org] = await tx.select().from(organisation).limit(1);
      const vatRate = (org?.vatRateBps ?? 1500) / 10000;
      const nhilRate = (org?.nhilRateBps ?? 250) / 10000;
      const getfundRate = (org?.getfundRateBps ?? 250) / 10000;
      const levyRate = nhilRate + getfundRate;
      const taxableBase = Math.round(order.subtotalPesewas / ((1 + levyRate) * (1 + vatRate)));
      const nhilAmount = Math.round(taxableBase * nhilRate);
      const getfundAmount = Math.round(taxableBase * getfundRate);
      const vatAmount = Math.max(0, order.subtotalPesewas - taxableBase - nhilAmount - getfundAmount);

      await tx.insert(ledgerEntries).values({
        storeId: order.storeId ?? (await this.resolveFulfilmentStoreId()),
        entryType: 'credit',
        category: 'revenue',
        amountPesewas: order.totalPesewas,
        vatAmountPesewas: vatAmount,
        nhilAmountPesewas: nhilAmount,
        getfundAmountPesewas: getfundAmount,
        description: `Online order ${order.orderNumber}`,
        referenceType: 'storefront_order',
        referenceId: order.id,
      });

      return row;
    });

    if (updated && opts.sendConfirmation) {
      const full = await this.getOrderById(orderId);
      this.email
        .sendOrderConfirmation({
          to: full.email,
          orderNumber: full.orderNumber,
          items: full.items.map((i) => ({
            name: i.name,
            quantity: i.quantity,
            pricePesewas: i.pricePesewas,
          })),
          subtotalPesewas: full.subtotalPesewas,
          shippingFeePesewas: full.shippingFeePesewas,
          totalPesewas: full.totalPesewas,
          paidPesewas: full.totalPesewas,
          paymentMethod: opts.method,
          trackUrl: this.trackUrl(full.orderNumber, full.email),
          shippingAddress: (full.shippingAddress ?? {}) as any,
        })
        .catch((err) => console.error('Failed to send order confirmation email', err));
    }

    return updated ?? this.getOrderById(orderId);
  }

  /**
   * Create a gateway collection link for an existing unpaid order.
   * Delegates to the payment-intent service so the storefront shares the same
   * lifecycle as the POS: the reference we store is the gateway order UUID and
   * `GET /storefront/orders/:id/payment-status` (or the webhook) confirms it.
   */
  async createNgeniusPaymentLink(
    orderId: string,
    opts: { channel?: 'card' | 'momo'; phone?: string; network?: 'MTN' | 'Telecel' | 'AT' } = {},
  ) {
    const order = await this.getOrderById(orderId);
    if (order.paymentStatus === 'paid') {
      throw new BadRequestException('Order is already paid');
    }
    if (order.status === 'cancelled') {
      throw new BadRequestException('Order cannot be paid in its current state');
    }

    const appUrl = this.storefrontUrl();
    const channel = opts.channel ?? 'card';
    const addr = (order.shippingAddress ?? {}) as Record<string, any>;
    const intent = await this.intents.create({
      channel,
      amountPesewas: order.totalPesewas,
      storefrontOrderId: order.id,
      payerPhone: opts.phone,
      payerNetwork: opts.network,
      email: order.email ?? undefined,
      description: `Order ${order.orderNumber} - JadeXpress`,
      // A shopper is not a cashier: they fetch a card, hunt for their CVV, maybe
      // ring the bank. The POS default of 10 minutes expired the link mid-payment
      // and the sweeper then closed the order at the bank, so the card was
      // declined with "payment has not been accepted" on an order we had killed.
      // An hour is still short enough that a stale link cannot be paid by accident,
      // and a capture after it is still picked up by the intent sync.
      ttlMinutes: 60,
      redirectUrl: `${appUrl}/checkout/success/${order.orderNumber}?gw=ngenius`,
      // Abandoning the pay page must not look like a successful order: send the
      // shopper back to checkout with the order number and a cancelled flag so
      // the page can say so out loud instead of showing a blank cart.
      cancelUrl: `${appUrl}/checkout?payment=cancelled&order=${order.orderNumber}`,
      // Shown on the bank's page and used as the billing/shipping block that
      // wallet methods require before the gateway will offer them.
      merchantOrderReference: order.orderNumber,
      customer: {
        name: addr.recipientName ?? undefined,
        email: order.email ?? undefined,
        phone: addr.phone ?? opts.phone,
        address: {
          line1: addr.street ?? undefined,
          city: addr.city ?? undefined,
          region: addr.region ?? undefined,
          countryCode: addr.country === 'Ghana' ? 'GH' : undefined,
        },
      },
    });

    await this.db
      .update(storefrontOrders)
      .set({
        paymentGateway: 'ngenius',
        paymentReference: intent.gatewayOrderRef,
        paymentMethod: channel,
        updatedAt: new Date(),
      })
      .where(eq(storefrontOrders.id, orderId));

    return {
      paymentUrl: intent.paymentUrl,
      orderReference: intent.gatewayOrderRef,
      intentId: intent.id,
      // Hosted page today — always 'redirect'. 'push' means the gateway can
      // prompt the payer's handset directly (not enabled on this outlet yet).
      delivery: intent.delivery,
    };
  }

  /**
   * Public poll for the checkout return page. Re-verifies with the gateway and
   * confirms the order if the collection captured — including when the customer
   * never made it back to the success page.
   */
  async getPaymentStatus(orderId: string) {
    const order = await this.getOrderById(orderId);
    if (order.paymentStatus === 'paid') {
      return { paymentStatus: 'paid', intentStatus: 'captured', intentReference: order.paymentReference };
    }

    const intent = await this.intents.syncForStorefrontOrder(orderId);
    if (!intent) {
      return { paymentStatus: order.paymentStatus, intentStatus: null, intentReference: null };
    }

    let paymentStatus: string = order.paymentStatus;
    if (intent.status === 'captured' && intent.gatewayOrderRef) {
      const updated = await this.markPaid(
        orderId,
        intent.gatewayOrderRef,
        'ngenius',
        intent.channel === 'momo' ? 'momo' : 'card',
      );
      paymentStatus = (updated as any)?.paymentStatus ?? 'paid';
    }

    return {
      paymentStatus,
      intentStatus: intent.status,
      intentReference: intent.reference,
    };
  }

  /**
   * Scope for "my orders" on the account pages. Customers read the orders
   * linked to their customer id; staff read the orders they placed or that
   * were checked out with their staff email (staff sign in with the same
   * address they shop with, so their customer-era and pre-attribution orders
   * stay visible instead of showing an empty account).
   */
  private async mineScope(viewer: OrderViewer) {
    if (viewer.type === 'customer') {
      return eq(storefrontOrders.customerId, viewer.sub);
    }
    return this.ownershipScope(viewer);
  }

  private async attachItems<T extends { id: string }>(rows: T[]) {
    if (rows.length === 0) return rows.map((row) => ({ ...row, items: [] }));
    const items = await this.db
      .select()
      .from(storefrontOrderItems)
      .where(inArray(storefrontOrderItems.orderId, rows.map((r) => r.id)));
    const byOrder = new Map<string, typeof items>();
    for (const item of items) {
      const list = byOrder.get(item.orderId) ?? [];
      list.push(item);
      byOrder.set(item.orderId, list);
    }
    return rows.map((row) => ({ ...row, items: byOrder.get(row.id) ?? [] }));
  }

  async listMine(viewer: OrderViewer) {
    const scope = await this.mineScope(viewer);
    const rows = await this.db
      .select()
      .from(storefrontOrders)
      .where(scope)
      .orderBy(desc(storefrontOrders.createdAt));
    return this.attachItems(rows);
  }

  /** One order from the signed-in account — accepts either its id or its order number. */
  async getMine(identifier: string, viewer: OrderViewer) {
    const looksLikeUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(identifier);
    const match = looksLikeUuid
      ? or(eq(storefrontOrders.id, identifier), eq(storefrontOrders.orderNumber, identifier))
      : eq(storefrontOrders.orderNumber, identifier);
    const scope = await this.mineScope(viewer);
    const [order] = await this.db
      .select()
      .from(storefrontOrders)
      .where(and(match, scope))
      .limit(1);
    if (!order) throw new NotFoundException('Order not found');

    const items = await this.db
      .select()
      .from(storefrontOrderItems)
      .where(eq(storefrontOrderItems.orderId, order.id));

    return { ...order, items };
  }

  /**
   * Supervisors and above see every storefront transaction; individual staff
   * only ever read the orders they placed (attributed staff id, or their own
   * staff email for orders checked out before attribution existed).
   */
  private canViewAllTransactions(viewer?: OrderViewer): boolean {
    if (!viewer) return true;
    const role = (viewer.role ?? '').toLowerCase();
    return canViewAllStaffWork(role) || role === 'admin';
  }

  private async ownershipScope(viewer: OrderViewer) {
    const [staff] = await this.db
      .select({ email: staffProfile.email })
      .from(staffProfile)
      .where(eq(staffProfile.id, viewer.sub))
      .limit(1);
    const email = staff?.email?.trim().toLowerCase();
    const byStaff = eq(storefrontOrders.createdByStaffId, viewer.sub);
    if (!email) return byStaff;
    return or(byStaff, sql`lower(${storefrontOrders.email}) = ${email}`)!;
  }

  async getOrderById(id: string, viewer?: OrderViewer) {
    const scope =
      viewer && !this.canViewAllTransactions(viewer)
        ? await this.ownershipScope(viewer)
        : undefined;
    const [order] = await this.db
      .select()
      .from(storefrontOrders)
      .where(and(eq(storefrontOrders.id, id), scope))
      .limit(1);
    if (!order) throw new NotFoundException('Order not found');

    const items = await this.db
      .select()
      .from(storefrontOrderItems)
      .where(eq(storefrontOrderItems.orderId, id));

    return { ...order, items };
  }

  async trackOrder(orderNumber: string, email: string) {
    const [order] = await this.db
      .select()
      .from(storefrontOrders)
      .where(
        and(
          eq(storefrontOrders.orderNumber, orderNumber),
          eq(storefrontOrders.email, email.toLowerCase()),
        ),
      )
      .limit(1);
    if (!order) throw new NotFoundException('Order not found');

    const items = await this.db
      .select()
      .from(storefrontOrderItems)
      .where(eq(storefrontOrderItems.orderId, order.id));

    return { ...order, items };
  }

  async updateStatus(id: string, dto: UpdateOrderStatusDto) {
    const [order] = await this.db
      .select()
      .from(storefrontOrders)
      .where(eq(storefrontOrders.id, id))
      .limit(1);
    if (!order) throw new NotFoundException('Order not found');

    if (dto.status === 'cancelled' && order.status === 'delivered') {
      throw new BadRequestException(
        'Delivered orders cannot be cancelled — process a refund instead',
      );
    }

    const previousStatus = order.status;
    const now = new Date().toISOString();

    // Courier metadata lives inside the shipping address (jsonb) because that
    // is the object the customer tracking page already reads. Only the keys the
    // admin actually sent are touched, so flipping a status alone can never
    // wipe a waybill number someone already typed.
    const address = { ...((order.shippingAddress ?? {}) as Record<string, unknown>) };
    const courier: Record<string, string> = {
      ...((address.courier as Record<string, string> | null | undefined) ?? {}),
    };
    for (const [key, value] of Object.entries(dto.courier ?? {})) {
      if (value === undefined) continue;
      const text = typeof value === 'string' ? value.trim() : '';
      if (text) courier[key] = text;
      else delete courier[key];
    }
    // Milestones are stamped once — editing the courier later must not rewrite
    // when the parcel actually left or arrived.
    if (dto.status === 'shipped' && !courier.dispatchedAt) courier.dispatchedAt = now;
    if (dto.status === 'delivered' && !courier.deliveredAt) courier.deliveredAt = now;

    const shippingAddress = {
      ...address,
      courier: Object.keys(courier).length > 0 ? courier : null,
    } as typeof order.shippingAddress;

    // A courier edit without a status change is still history worth showing, but
    // it must not read as "Confirmed — preparing" in the customer timeline. It
    // gets its own neutral key instead of reusing the current status.
    const statusChanged = dto.status !== previousStatus;
    const entryStatus = statusChanged ? dto.status : 'delivery_update';
    const entryNote =
      dto.note?.trim() ||
      (statusChanged ? this.statusNote(dto.status, courier) : 'Delivery details updated');

    const timeline = [
      ...(order.timeline ?? []),
      { status: entryStatus, note: entryNote, createdAt: now },
    ];

    // Cancelling releases the reserved stock back to the fulfilment store.
    if (dto.status === 'cancelled' && order.status !== 'cancelled' && order.storeId) {
      const storeId = order.storeId;
      const updated = await this.db.transaction(async (tx) => {
        // Claim the transition first — a concurrent cancel sees no row and
        // skips restocking entirely (prevents double stock release).
        const [claimed] = await tx
          .update(storefrontOrders)
          .set({ status: dto.status, timeline, shippingAddress, updatedAt: new Date() })
          .where(and(eq(storefrontOrders.id, id), ne(storefrontOrders.status, 'cancelled')))
          .returning();
        if (!claimed) return null;

        const items = await tx
          .select()
          .from(storefrontOrderItems)
          .where(eq(storefrontOrderItems.orderId, id));

        const qtyByProduct = new Map<string, number>();
        for (const item of items) {
          if (!item.productId) continue;
          qtyByProduct.set(item.productId, (qtyByProduct.get(item.productId) ?? 0) + item.quantity);
        }

        if (qtyByProduct.size > 0) {
          const locked = await tx
            .select()
            .from(stockItems)
            .where(and(inArray(stockItems.productId, [...qtyByProduct.keys()]), eq(stockItems.storeId, storeId)))
            .for('update');
          const stockMap = new Map(locked.map((s) => [s.productId, s]));

          const movementInserts: any[] = [];
          const runningQty = new Map<string, number>();
          for (const item of items) {
            if (!item.productId) continue;
            const qtyBefore = runningQty.get(item.productId) ?? stockMap.get(item.productId)?.quantityOnHand ?? 0;
            const qtyAfter = qtyBefore + item.quantity;
            runningQty.set(item.productId, qtyAfter);
            movementInserts.push({
              productId: item.productId,
              storeId,
              type: 'return_in' as const,
              quantityChange: item.quantity,
              quantityBefore: qtyBefore,
              quantityAfter: qtyAfter,
              referenceType: 'storefront_order_cancel',
              referenceId: id,
            });
          }
          await tx.insert(stockMovements).values(movementInserts);

          for (const [productId, totalQty] of qtyByProduct) {
            const [row] = await tx
              .update(stockItems)
              .set({ quantityOnHand: sql`${stockItems.quantityOnHand} + ${totalQty}`, lastMovementAt: new Date(), updatedAt: new Date() })
              .where(and(eq(stockItems.productId, productId), eq(stockItems.storeId, storeId)))
              .returning({ id: stockItems.id });
            // The stock row should exist (it was decremented at order time),
            // but recreate it defensively if it was deleted since.
            if (!row) {
              await tx.insert(stockItems).values({ productId, storeId, quantityOnHand: totalQty });
            }
          }
        }

        return claimed;
      });
      if (updated) {
        // Cancelling released units back to the shelf — re-check the products.
        const restored = await this.db
          .select({ productId: storefrontOrderItems.productId })
          .from(storefrontOrderItems)
          .where(eq(storefrontOrderItems.orderId, id));
        await this.stockAlerts.evaluateProducts(
          restored.map((r) => r.productId).filter((p): p is string => Boolean(p)),
          storeId,
        );
      }
      return updated ?? this.getOrderById(id);
    }

    const [updated] = await this.db
      .update(storefrontOrders)
      .set({ status: dto.status, timeline, shippingAddress, updatedAt: new Date() })
      .where(eq(storefrontOrders.id, id))
      .returning();

    // Keep the customer in the loop the moment the parcel moves. Fire and
    // forget: a mail outage must not turn a saved status change into a 500.
    if (
      updated &&
      updated.status !== previousStatus &&
      (updated.status === 'shipped' || updated.status === 'delivered')
    ) {
      this.email
        .sendDeliveryUpdate({
          to: updated.email,
          customerName: shippingAddress?.recipientName,
          orderNumber: updated.orderNumber,
          status: updated.status,
          courier: shippingAddress?.courier ?? null,
          note: dto.note?.trim() || undefined,
          trackUrl: this.trackUrl(updated.orderNumber, updated.email),
        })
        .catch((err) => console.error('Failed to send delivery update email', err));
    }

    return updated;
  }

  /** Sentence shown on the customer timeline when the admin leaves the note blank. */
  private statusNote(status: string, courier: Record<string, string>): string {
    const carrier = courier.provider?.trim();
    switch (status) {
      case 'processing':
        return 'Order confirmed and being prepared';
      case 'shipped':
        return carrier ? `Handed to ${carrier} for delivery` : 'Dispatched for delivery';
      case 'delivered':
        return carrier
          ? `Delivered by ${carrier} — courier service completed`
          : 'Delivered — courier service completed';
      case 'cancelled':
        return 'Order cancelled';
      default:
        return 'Order placed';
    }
  }

  async listAll(status?: string, viewer?: OrderViewer) {
    const scope =
      viewer && !this.canViewAllTransactions(viewer)
        ? await this.ownershipScope(viewer)
        : undefined;
    const where = and(
      status ? eq(storefrontOrders.status, status as any) : undefined,
      scope,
    );
    const rows = where
      ? await this.db
          .select()
          .from(storefrontOrders)
          .where(where)
          .orderBy(desc(storefrontOrders.createdAt))
      : await this.db.select().from(storefrontOrders).orderBy(desc(storefrontOrders.createdAt));

    if (rows.length === 0) return [];

    // One extra query rather than one per order — the admin list shows unit
    // counts and line items, and the client mapper already expects `items`.
    const items = await this.db
      .select()
      .from(storefrontOrderItems)
      .where(inArray(storefrontOrderItems.orderId, rows.map((r) => r.id)));

    const byOrder = new Map<string, typeof items>();
    for (const item of items) {
      const list = byOrder.get(item.orderId) ?? [];
      list.push(item);
      byOrder.set(item.orderId, list);
    }

    return rows.map((row) => ({ ...row, items: byOrder.get(row.id) ?? [] }));
  }

  /** Early stock check before checkout — the authoritative check with row
   *  locks happens inside createOrder's transaction; this just gives the
   *  customer a fast, friendly error first. */
  async validateStock(items: CreateOrderDto['items']) {
    const storeId = await this.resolveFulfilmentStoreId();
    const productIds = items.filter((i) => i.productId).map((i) => i.productId!);
    if (productIds.length === 0) return;

    const rows = await this.db
      .select({ id: products.id, name: products.name, status: products.status })
      .from(products)
      .where(inArray(products.id, productIds));
    const productMap = new Map(rows.map((r) => [r.id, r]));

    const qtyByProduct = new Map<string, number>();
    for (const item of items) {
      if (!item.productId) continue;
      qtyByProduct.set(item.productId, (qtyByProduct.get(item.productId) ?? 0) + item.quantity);
    }
    const stock = await this.db
      .select({ productId: stockItems.productId, quantityOnHand: stockItems.quantityOnHand })
      .from(stockItems)
      .where(and(inArray(stockItems.productId, [...qtyByProduct.keys()]), eq(stockItems.storeId, storeId)));
    const stockMap = new Map(stock.map((s) => [s.productId, s.quantityOnHand]));

    for (const [productId, totalQty] of qtyByProduct) {
      const product = productMap.get(productId);
      if (!product || product.status !== 'active') {
        throw new BadRequestException(`${product?.name ?? 'An item'} is no longer available`);
      }
      const available = stockMap.get(productId) ?? 0;
      if (available < totalQty) {
        throw new ConflictException(
          available <= 0
            ? `${product.name} is out of stock`
            : `Only ${available} left in stock for ${product.name}`,
        );
      }
    }
  }
}
