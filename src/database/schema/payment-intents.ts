/**
 * Payment intents — one row per gateway collection attempt.
 *
 * This is the single source of truth for "did the money actually arrive?".
 * Both surfaces create intents:
 *   - POS checkout (store_id + sale_id once consumed)
 *   - Storefront orders (storefront_order_id)
 *
 * Status lifecycle:
 *   created → pending_customer → authorized → captured
 *                            ↘ failed | expired | cancelled
 *
 * `captured` is the only status that may accompany a completed sale.
 * A cashier-typed MoMo/card reference stays `source = 'manual'`/'terminal' on
 * the payment row — it never claims gateway verification.
 */
import { pgTable, uuid, varchar, text, integer, timestamp, index } from 'drizzle-orm/pg-core';
import { stores } from './organisation';
import { staffProfile } from './staff';
import { customers } from './customers';

export const paymentIntents = pgTable(
  'payment_intent',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    // Our own idempotency key (PI-<epoch>-<rand>) — safe to log/expose
    reference: varchar('reference', { length: 64 }).notNull().unique(),
    gateway: varchar('gateway', { length: 30 }).notNull().default('ngenius'),
    channel: varchar('channel', { length: 20 }).notNull(), // card | momo
    status: varchar('status', { length: 30 }).notNull().default('created'),
    // How the prompt reached the payer: redirect (hosted page) | push | terminal
    delivery: varchar('delivery', { length: 20 }).notNull().default('redirect'),

    amountPesewas: integer('amount_pesewas').notNull(),
    currencyCode: varchar('currency_code', { length: 10 }).notNull().default('GHS'),

    storeId: uuid('store_id').references(() => stores.id),
    // Set once a sale consumes this intent — a second sale can never reuse it
    saleId: uuid('sale_id'),
    storefrontOrderId: uuid('storefront_order_id'),
    customerId: uuid('customer_id').references(() => customers.id),
    cashierId: uuid('cashier_id').references(() => staffProfile.id),

    payerPhone: varchar('payer_phone', { length: 30 }),
    payerNetwork: varchar('payer_network', { length: 30 }), // MTN | Telecel | AT

    // Gateway-side identifiers (N-Genius order UUID)
    gatewayOrderRef: varchar('gateway_order_ref', { length: 100 }),
    paymentUrl: text('payment_url'),
    // Raw gateway state, kept verbatim for support/disputes
    gatewayState: varchar('gateway_state', { length: 40 }),
    // Card network reported by the gateway on capture — VISA | MASTERCARD.
    // Null for MoMo intents and card slips typed/attested at the till.
    cardScheme: varchar('card_scheme', { length: 30 }),
    failureReason: text('failure_reason'),

    expiresAt: timestamp('expires_at', { withTimezone: true }),
    capturedAt: timestamp('captured_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('payment_intent_store_created_idx').on(t.storeId, t.createdAt),
    index('payment_intent_status_idx').on(t.status),
    index('payment_intent_gateway_ref_idx').on(t.gatewayOrderRef),
    index('payment_intent_sale_idx').on(t.saleId),
    index('payment_intent_order_idx').on(t.storefrontOrderId),
  ],
);
