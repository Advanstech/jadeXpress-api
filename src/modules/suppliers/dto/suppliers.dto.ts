import { z } from 'zod';

export const CreateSupplierSchema = z.object({
  code: z.string().min(1).max(30),
  name: z.string().min(1).max(255),
  contactPerson: z.string().max(255).optional(),
  email: z.string().email().or(z.literal('')).optional(),
  phone: z.string().max(30).optional(),
  address: z.string().optional(),
  city: z.string().max(100).optional(),
  country: z.string().max(100).default('Ghana'),
  taxId: z.string().max(100).optional(),
  paymentTermsDays: z.number().int().min(0).default(30),
  creditLimitPesewas: z.number().int().min(0).default(0),
  catalogueUrl: z.string().max(2000).optional(),
  notes: z.string().optional(),
});

export const UpdateSupplierSchema = CreateSupplierSchema.partial().extend({
  // `DELETE /suppliers/:id` only deactivates, so an explicit flag is the way
  // back for a supplier that was deactivated by mistake.
  isActive: z.boolean().optional(),
});

export const PurchaseOrderItemSchema = z.object({
  productId: z.string().uuid(),
  quantityOrdered: z.number().int().min(1),
  unitCostPesewas: z.number().int().min(0),
  batchNumber: z.string().max(100).optional(),
  expiryDate: z.string().date().optional(),
  // True when the invoice wizard created this product for this invoice.
  // Stamps product.created_by_purchase_order_id so invoice deletion can
  // remove products the invoice brought without touching pre-existing ones.
  isNew: z.boolean().optional(),
});

export const CreatePurchaseOrderSchema = z.object({
  supplierId: z.string().uuid(),
  storeId: z.string().uuid(),
  expectedDeliveryDate: z.string().date().optional(),
  items: z.array(PurchaseOrderItemSchema).min(1),
  notes: z.string().optional(),
  approvedById: z.string().uuid().optional(),
  invoiceNumber: z.string().optional(),
  invoiceDate: z.string().date().optional(),
  invoiceTotalGhs: z.number().optional(),
  invoiceDiscountGhs: z.number().min(0).optional(),
  invoiceDiscountPercent: z.number().min(0).max(100).optional(),
  invoiceImageUrl: z.string().url().optional(),
  // Whether the invoice data was extracted via OCR (AI scan) or entered manually.
  // Defaults to false (manual) — the wizard sets this to true when OCR is used.
  ocrExtracted: z.boolean().default(false),
});

export const ReceiveGoodsSchema = z.object({
  purchaseOrderId: z.string().uuid(),
  invoiceNumber: z.string().max(100).optional(),
  invoiceImageUrl: z.string().url().optional(),
  items: z.array(z.object({
    purchaseItemId: z.string().uuid(),
    quantityReceived: z.number().int().min(0),
    batchNumber: z.string().optional(),
    expiryDate: z.string().date().optional(),
  })).min(1),
  notes: z.string().optional(),
});

export const PayPurchaseOrderSchema = z.object({
  amountPesewas: z.number().int().positive(),
  paymentMethod: z.enum(['cash', 'bank', 'momo', 'cheque']).default('bank'),
  reference: z.string().max(100).optional(),
  notes: z.string().optional(),
});

export type CreateSupplierDto = z.infer<typeof CreateSupplierSchema>;
export type UpdateSupplierDto = z.infer<typeof UpdateSupplierSchema>;
export type CreatePurchaseOrderDto = z.infer<typeof CreatePurchaseOrderSchema>;
export type ReceiveGoodsDto = z.infer<typeof ReceiveGoodsSchema>;
export type PayPurchaseOrderDto = z.infer<typeof PayPurchaseOrderSchema>;

export const ApprovePurchaseOrderSchema = z.object({
  notes: z.string().optional(),
  items: z.array(z.object({
    productId: z.string().uuid(),
    sellingPricePesewas: z.number().int().min(0),
  })).optional(),
});
export type ApprovePurchaseOrderDto = z.infer<typeof ApprovePurchaseOrderSchema>;

export const UpdatePurchaseOrderItemsSchema = z.object({
  items: z.array(z.object({
    purchaseItemId: z.string().uuid(),
    productId: z.string().uuid(),
    name: z.string().min(1),
    quantityReceived: z.number().int().min(0),
    unitCostPesewas: z.number().int().min(0),
    unit: z.string().min(1).max(50).optional(),
    packSize: z.number().int().min(1).optional(),
    sellingPricePesewas: z.number().int().min(0).optional(),
  })).min(1),
  invoiceTotalGhs: z.number().optional(),
  invoiceDiscountGhs: z.number().min(0).optional(),
  invoiceDiscountPercent: z.number().min(0).max(100).optional(),
});
export type UpdatePurchaseOrderItemsDto = z.infer<typeof UpdatePurchaseOrderItemsSchema>;
