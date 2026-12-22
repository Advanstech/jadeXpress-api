import { z } from 'zod';

export const CreateProductSchema = z.object({
  // Optional on purpose: when omitted or blank the service allocates a unique
  // SKU (NAME8CH-XXXX-YYYY) so no product can ever land without one.
  sku: z.string().trim().max(100).optional().nullable(),
  barcode: z.string().max(100).optional().nullable(),
  name: z.string().min(1).max(255),
  slug: z.string().min(1).max(255).optional().nullable(),
  genericName: z.string().max(255).optional().nullable(),
  description: z.string().optional().nullable(),
  categoryId: z.string().uuid().optional().nullable().or(z.literal('')),
  primarySupplierId: z.string().uuid().optional().nullable().or(z.literal('')),
  type: z.enum(['supplement', 'beauty', 'otc_medicine', 'rx_medicine', 'equipment', 'consumable']).default('supplement'),
  costPricePesewas: z.number().int().min(0),
  sellingPricePesewas: z.number().int().min(0),
  taxable: z.boolean().default(true),
  unit: z.string().default('piece'),
  packSize: z.number().int().min(1).default(1),
  imageUrl: z.string().optional().nullable(),
  dosageForm: z.string().max(100).optional().nullable(),
  strength: z.string().max(100).optional().nullable(),
  manufacturer: z.string().max(255).optional().nullable(),
  countryOfOrigin: z.string().max(100).optional().nullable(),
  storageInstructions: z.string().optional().nullable(),
  allergens: z.array(z.string()).default([]),
  warnings: z.string().optional().nullable(),
  requiresPrescription: z.boolean().default(false),
  reorderPoint: z.number().int().min(0).default(5),
  reorderQty: z.number().int().min(0).default(10),
  minStockLevel: z.number().int().min(0).default(0),
  maxStockLevel: z.number().int().min(0).optional().nullable(),
  tags: z.array(z.string()).default([]),
  expiryDate: z.string().optional().nullable(),
  // Storefront merchandising flags — surfaced on enter_ homepage/shop sections
  isFeatured: z.boolean().optional(),
  isBestseller: z.boolean().optional(),
});

// Updates also cover the storefront-only columns. Keeping these out of the
// create contract avoids forcing POS/invoice product creation to supply them,
// while still allowing the admin catalog editor to change them (previously
// Zod silently stripped status, brand, descriptions and images on update).
export const UpdateProductSchema = CreateProductSchema.partial().extend({
  brand: z.string().max(150).optional().nullable(),
  status: z.enum(['active', 'inactive', 'discontinued']).optional(),
  shortDescription: z.string().max(500).optional().nullable(),
  images: z.array(z.string()).optional(),
  ingredients: z.string().optional().nullable(),
  usageInstructions: z.string().optional().nullable(),
  benefits: z.array(z.string()).optional(),
  compareAtPricePesewas: z.number().int().min(0).optional().nullable(),
});

export const StockAdjustmentSchema = z.object({
  productId: z.string().uuid(),
  storeId: z.string().uuid(),
  batchId: z.string().uuid().optional(),
  type: z.enum(['adjustment_in', 'adjustment_out', 'opening_stock']),
  quantity: z.number().int().min(1),
  costPricePesewas: z.number().int().min(0).optional(),
  notes: z.string().optional(),
});

export const CreateBatchSchema = z.object({
  productId: z.string().uuid(),
  storeId: z.string().uuid(),
  supplierId: z.string().uuid().optional(),
  purchaseOrderId: z.string().uuid().optional(),
  batchNumber: z.string().max(100).optional(),
  quantityReceived: z.number().int().min(1),
  costPricePesewas: z.number().int().min(0),
  expiryDate: z.string().date().optional(),
  manufacturedDate: z.string().date().optional(),
});

export const CreateCategorySchema = z.object({
  name: z.string().min(1).max(150),
  slug: z.string().min(1).max(150),
  description: z.string().optional(),
  parentId: z.string().uuid().optional(),
  iconUrl: z.string().url().optional(),
  sortOrder: z.number().int().default(0),
});

export type CreateProductDto = z.infer<typeof CreateProductSchema>;
export type UpdateProductDto = z.infer<typeof UpdateProductSchema>;
export type StockAdjustmentDto = z.infer<typeof StockAdjustmentSchema>;
export type CreateBatchDto = z.infer<typeof CreateBatchSchema>;
export type CreateCategoryDto = z.infer<typeof CreateCategorySchema>;
