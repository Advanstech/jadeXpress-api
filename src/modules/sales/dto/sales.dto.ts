import { z } from 'zod';

export const SaleItemInputSchema = z.object({
  productId: z.string().uuid(),
  batchId: z.string().uuid().optional(),
  quantity: z.number().int().min(1),
  unitPricePesewas: z.number().int().min(0),
  discountAmountPesewas: z.number().int().min(0).default(0),
  productNameSnapshot: z.string(),
  productSkuSnapshot: z.string(),
});

export const TenderBreakdownSchema = z.object({
  type: z.enum(['cash', 'momo', 'card', 'store_credit']),
  amountPesewas: z.number().int().min(0),
  reference: z.string().optional(),
  // How this line was proven. A split is mixed: the cash share is manual, a
  // MoMo share paid on the bank's page is gateway, one paid on the Stanbic
  // POS device is terminal.
  source: z.enum(['gateway', 'terminal', 'manual']).optional(),
});

/**
 * Physical card terminal used outside the POS app. No API exists for these
 * devices — the cashier records the slip details so the money can be
 * reconciled against the terminal's end-of-day settlement report.
 */
export const TerminalSlipSchema = z.object({
  reference: z.string().min(1).max(100),
  terminalId: z.string().max(50).optional(),
  last4: z.string().max(4).optional(),
  approvalCode: z.string().max(30).optional(),
  slipUrl: z.string().url().max(500).optional(),
});

export const CreateSaleSchema = z.object({
  // Client-generated UUID — idempotency for offline sync
  clientId: z.string().uuid(),
  storeId: z.string().uuid(),
  customerId: z.string().uuid().optional(),
  shiftId: z.string().uuid().optional(),
  items: z.array(SaleItemInputSchema).min(1),
  tenderType: z.enum(['cash', 'momo', 'card', 'store_credit', 'split']).default('cash'),
  tenderBreakdown: z.array(TenderBreakdownSchema).default([]),
  tenderedPesewas: z.number().int().min(0),
  discountAmountPesewas: z.number().int().min(0).default(0),
  discountAuthorizedById: z.string().uuid().optional(),
  loyaltyPointsRedeemed: z.number().int().min(0).default(0),
  momoReference: z.string().optional(),
  cardReference: z.string().optional(),
  // Gateway-verified collection (payment_intent must be `captured`)
  paymentIntentId: z.string().uuid().optional(),
  // How the money was proven. The till states it so a device-captured MoMo or
  // card sale is never filed as a bare cashier-typed reference: a captured
  // intent always wins ('gateway'), otherwise this decides between a physical
  // device ('terminal') and a typed reference ('manual').
  tenderSource: z.enum(['gateway', 'terminal', 'manual']).optional(),
  // Physical device that took the money (Stanbic POS terminal id) when the
  // tender was captured on the device rather than on the bank's page.
  deviceId: z.string().max(50).optional(),
  // Money captured on a physical terminal — self-attested, recorded as such
  terminal: TerminalSlipSchema.optional(),
  createdOffline: z.boolean().default(false),
  notes: z.string().optional(),
});

export const HoldSaleSchema = z.object({
  saleId: z.string().uuid(),
  heldNote: z.string().optional(),
});

export const VoidSaleSchema = z.object({
  saleId: z.string().uuid(),
  reason: z.string().min(1),
  authorizedById: z.string().uuid(),
});

export type CreateSaleDto = z.infer<typeof CreateSaleSchema>;
export type HoldSaleDto = z.infer<typeof HoldSaleSchema>;
export type VoidSaleDto = z.infer<typeof VoidSaleSchema>;
