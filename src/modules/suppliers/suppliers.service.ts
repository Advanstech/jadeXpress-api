import { Injectable, Inject, NotFoundException, ConflictException, BadRequestException } from '@nestjs/common';
import { eq, and, or, desc, sql, ilike, inArray, isNull, sum, ne } from 'drizzle-orm';
import { DRIZZLE, DrizzleDB } from '../../database/database.module';
import {
  stores,
  suppliers,
  purchaseOrders,
  purchaseItems,
  supplierInvoices,
  invoicePayments,
  stockBatches,
  stockItems,
  stockMovements,
  categories,
  ledgerEntries,
  staffProfile,
  saleItems,
  refundItems,
  storefrontOrderItems,
  stockTransferItems,
  stockAlerts,
  rxItems,
  demandForecasts,
  coPurchasePatterns,
} from '../../database/schema';
import { getTableColumns } from 'drizzle-orm';
import { products } from '../../database/schema/inventory';
import { paginate, PaginationDto } from '../../common/dto/pagination.dto';
import type {
  CreateSupplierDto, UpdateSupplierDto,
  CreatePurchaseOrderDto, ReceiveGoodsDto, UpdatePurchaseOrderItemsDto,
  PayPurchaseOrderDto,
} from './dto/suppliers.dto';
import { titleCase, normalizeForCompare } from '../../common/utils/normalize';
import { StockAlertsService } from '../inventory/stock-alerts.service';

@Injectable()
export class SuppliersService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly stockAlerts: StockAlertsService,
  ) {}

  async list(query: PaginationDto & { includeInactive?: boolean }) {
    const { page, limit, search, includeInactive } = query;
    const offset = (page - 1) * limit;

    const conditions: any[] = [];
    if (search) conditions.push(ilike(suppliers.name, `%${search}%`));
    // By default only active suppliers are listed. Product dropdowns pass
    // includeInactive=true so a soft-deleted supplier still appears — this
    // keeps the product's primarySupplierId reference intact on edit/save.
    if (!includeInactive) conditions.push(eq(suppliers.isActive, true));

    const where = conditions.length > 0 ? and(...conditions) : undefined;

    const [data, [{ count }]] = await Promise.all([
      this.db.select().from(suppliers).where(where).orderBy(suppliers.name).limit(limit).offset(offset),
      this.db.select({ count: sql<number>`count(*)` }).from(suppliers).where(where),
    ]);
    return paginate(data, Number(count), page, limit);
  }

  async getById(id: string) {
    const [supplier] = await this.db.select().from(suppliers).where(eq(suppliers.id, id)).limit(1);
    if (!supplier) throw new NotFoundException('Supplier not found');
    // Outstanding payable across every PO — the detail sheet's lists are
    // paginated, so summing loaded rows would understate the figure.
    const [{ total }] = await this.db
      .select({ total: sql<number>`coalesce(sum(${purchaseOrders.balancePesewas}), 0)` })
      .from(purchaseOrders)
      .where(eq(purchaseOrders.supplierId, id));
    return { ...supplier, outstandingPesewas: Number(total) };
  }

  async delete(id: string) {
    const [supplier] = await this.db
      .update(suppliers)
      .set({ isActive: false, updatedAt: new Date() })
      .where(eq(suppliers.id, id))
      .returning();
    if (!supplier) throw new NotFoundException('Supplier not found');
    return { success: true };
  }

  async create(dto: CreateSupplierDto) {
    const normalizedName = titleCase(dto.name);
    // Deduplicate by name (case-insensitive, normalized)
    const [existing] = await this.db
      .select()
      .from(suppliers)
      .where(ilike(suppliers.name, normalizedName))
      .limit(1);

    // Double-check with normalized comparison to catch special-char differences
    if (existing && normalizeForCompare(existing.name) === normalizeForCompare(normalizedName)) {
      // If the existing supplier was soft-deleted (inactive), reactivate it so
      // the supplier becomes visible in the default active-only list again.
      if (!existing.isActive) {
        const [reactivated] = await this.db
          .update(suppliers)
          .set({ isActive: true, updatedAt: new Date() })
          .where(eq(suppliers.id, existing.id))
          .returning();
        return reactivated;
      }
      return existing;
    }

    const [supplier] = await this.db.insert(suppliers).values({ ...dto, name: normalizedName }).returning();
    return supplier;
  }

  async update(id: string, dto: UpdateSupplierDto) {
    const updateData = { ...dto };
    if (dto.name) {
      updateData.name = titleCase(dto.name);
    }
    const [supplier] = await this.db
      .update(suppliers)
      .set({ ...updateData, updatedAt: new Date() })
      .where(eq(suppliers.id, id))
      .returning();
    if (!supplier) throw new NotFoundException('Supplier not found');
    return supplier;
  }

  async getSupplierPOs(supplierId: string, query: PaginationDto) {
    const { page, limit } = query;
    const offset = (page - 1) * limit;
    const where = eq(purchaseOrders.supplierId, supplierId);

    const [data, [{ count }]] = await Promise.all([
      this.db.select({
        ...getTableColumns(purchaseOrders),
        approverName: sql<string>`concat(${staffProfile.firstName}, ' ', ${staffProfile.lastName})`,
        storeName: stores.name,
        storeCode: stores.code,
        storeCity: stores.city,
      })
      .from(purchaseOrders)
      .leftJoin(staffProfile, eq(purchaseOrders.approvedById, staffProfile.id))
      .leftJoin(stores, eq(purchaseOrders.storeId, stores.id))
      .where(where)
      .orderBy(desc(purchaseOrders.orderDate)).limit(limit).offset(offset),
      this.db.select({ count: sql<number>`count(*)` }).from(purchaseOrders).where(where),
    ]);
    return paginate(data, Number(count), page, limit);
  }

  async getSupplierInvoices(supplierId: string, query: PaginationDto) {
    const { page, limit } = query;
    const offset = (page - 1) * limit;
    const where = eq(supplierInvoices.supplierId, supplierId);

    const [data, [{ count }]] = await Promise.all([
      this.db.select().from(supplierInvoices).where(where)
        .orderBy(desc(supplierInvoices.createdAt)).limit(limit).offset(offset),
      this.db.select({ count: sql<number>`count(*)` }).from(supplierInvoices).where(where),
    ]);
    return paginate(data, Number(count), page, limit);
  }

  async getSupplierProducts(supplierId: string, storeId?: string) {
    // Collect product IDs from POs and stock batches for this supplier
    const supplierPOs = await this.db
      .select({ id: purchaseOrders.id })
      .from(purchaseOrders)
      .where(eq(purchaseOrders.supplierId, supplierId));

    const poIds = supplierPOs.map((po) => po.id);

    const [poProductRows, batchProductRows] = await Promise.all([
      poIds.length > 0
        ? this.db
            .selectDistinct({ productId: purchaseItems.productId })
            .from(purchaseItems)
            .where(inArray(purchaseItems.purchaseOrderId, poIds))
        : [],
      this.db
        .selectDistinct({ productId: stockBatches.productId })
        .from(stockBatches)
        .where(eq(stockBatches.supplierId, supplierId)),
    ]);

    const ids = new Set<string>();
    for (const row of poProductRows) {
      if (row.productId) ids.add(row.productId);
    }
    for (const row of batchProductRows) {
      if (row.productId) ids.add(row.productId);
    }

    const productIds = Array.from(ids);

    const whereClause =
      productIds.length > 0
        ? or(
            eq(products.primarySupplierId, supplierId),
            inArray(products.id, productIds),
          )
        : eq(products.primarySupplierId, supplierId);

    const rows = await this.db
      .select({
        product: products,
        category: categories,
        stockItem: stockItems,
      })
      .from(products)
      .leftJoin(categories, eq(products.categoryId, categories.id))
      .leftJoin(
        stockItems,
        storeId
          ? and(eq(stockItems.productId, products.id), eq(stockItems.storeId, storeId))
          : eq(stockItems.productId, products.id),
      )
      .where(whereClause)
      .orderBy(desc(products.createdAt));

    const mappedData = rows.map((row) => ({
      ...row.product,
      category: row.category?.name ?? null,
      quantity: row.stockItem?.quantityOnHand ?? 0,
      stockLevel: row.stockItem?.quantityOnHand ?? 0,
    }));

    const uniqueData = Array.from(new Map(mappedData.map((item) => [item.id, item])).values());

    return { data: uniqueData, total: uniqueData.length };
  }

  // ── Purchase Orders ────────────────────────────────────────────────────────
  async createPurchaseOrder(dto: CreatePurchaseOrderDto, raisedById: string) {
    // Trim invoice number to avoid trailing/leading whitespace mismatches
    if (dto.invoiceNumber) {
      dto.invoiceNumber = dto.invoiceNumber.trim();
    }

    // Prevent duplicate invoice upload — check before anything else
    if (dto.invoiceNumber) {
      const [existing] = await this.db
        .select({ id: supplierInvoices.id, supplierId: supplierInvoices.supplierId })
        .from(supplierInvoices)
        .where(
          and(
            eq(supplierInvoices.invoiceNumber, dto.invoiceNumber),
            eq(supplierInvoices.supplierId, dto.supplierId),
          ),
        )
        .limit(1);
      if (existing) {
        throw new ConflictException(
          `Invoice number "${dto.invoiceNumber}" already exists for this supplier. Duplicate invoices are not allowed.`,
        );
      }
    }

    const poNumber = `PO-${Date.now().toString(36).toUpperCase()}`;

    const subtotal = dto.items.reduce(
      (sum, i) => sum + i.unitCostPesewas * i.quantityOrdered, 0,
    );

    // Compute invoice discount in pesewas
    let discountPesewas = 0;
    if (dto.invoiceDiscountPercent !== undefined && dto.invoiceDiscountPercent > 0) {
      discountPesewas = Math.round(subtotal * (dto.invoiceDiscountPercent / 100));
    } else if (dto.invoiceDiscountGhs !== undefined && dto.invoiceDiscountGhs > 0) {
      discountPesewas = Math.round(dto.invoiceDiscountGhs * 100);
    }

    // Invoice total after discount — frontend may also send the exact final total
    const invoiceTotalPesewas =
      dto.invoiceTotalGhs !== undefined
        ? Math.round(dto.invoiceTotalGhs * 100)
        : Math.max(0, subtotal - discountPesewas);

    return this.db.transaction(async (tx) => {
      const [po] = await tx.insert(purchaseOrders).values({
        poNumber,
        storeId: dto.storeId,
        supplierId: dto.supplierId,
        raisedById,
        approvedById: dto.approvedById,
        subtotalPesewas: subtotal,
        totalPesewas: invoiceTotalPesewas,
        paidAmountPesewas: 0,
        balancePesewas: invoiceTotalPesewas,
        paymentStatus: 'pending',
        notes: dto.notes,
        expectedDeliveryDate: dto.expectedDeliveryDate,
      }).returning();

      const insertedItems = await tx.insert(purchaseItems).values(
        dto.items.map((item) => ({
          purchaseOrderId: po.id,
          productId: item.productId,
          quantityOrdered: item.quantityOrdered,
          quantityReceived: 0,
          unitCostPesewas: item.unitCostPesewas,
          totalCostPesewas: item.unitCostPesewas * item.quantityOrdered,
          batchNumber: item.batchNumber,
          expiryDate: item.expiryDate,
        })),
      ).returning();

      // Stamp provenance on products the wizard created for this invoice so
      // deleteInvoice can remove them without touching pre-existing catalog
      // items. Only stamp when unset — never steal provenance from an
      // earlier PO if the same product is re-flagged.
      const newProductIds = dto.items.filter((i) => i.isNew).map((i) => i.productId);
      if (newProductIds.length > 0) {
        await tx.update(products)
          .set({ createdByPurchaseOrderId: po.id })
          .where(and(
            inArray(products.id, newProductIds),
            isNull(products.createdByPurchaseOrderId),
          ));
      }

      if (dto.invoiceNumber) {
        await tx.insert(supplierInvoices).values({
          invoiceNumber: dto.invoiceNumber,
          supplierId: dto.supplierId,
          purchaseOrderId: po.id,
          issuedDate: dto.invoiceDate || new Date().toISOString().split('T')[0],
          totalAmountPesewas: invoiceTotalPesewas,
          discountPesewas,
          discountPercent: dto.invoiceDiscountPercent,
          balancePesewas: invoiceTotalPesewas,
          imageUrl: dto.invoiceImageUrl,
          ocrExtracted: dto.ocrExtracted ?? false,
          ocrConfirmed: dto.ocrExtracted ?? false,
          uploadedById: raisedById,
          confirmedById: dto.ocrExtracted ? raisedById : undefined,
        });
      }

      return { ...po, items: insertedItems };
    });
  }

  // ── Delete Invoice ────────────────────────────────────────────────────────────
  async deleteInvoice(id: string, storeId?: string) {
    const reversedProductIds = new Set<string>();
    let reversedStoreId: string | undefined;
    const result = await this.db.transaction(async (tx) => {
      const [invoice] = await tx.select().from(supplierInvoices).where(eq(supplierInvoices.id, id));
      if (!invoice) {
        throw new NotFoundException('Invoice not found');
      }

      if (invoice.paidAmountPesewas > 0) {
        throw new BadRequestException('Cannot delete an invoice that has been partially or fully paid');
      }

      if (invoice.purchaseOrderId) {
        const [po] = await tx.select().from(purchaseOrders).where(eq(purchaseOrders.id, invoice.purchaseOrderId));
        if (po && storeId && po.storeId !== storeId) {
          throw new NotFoundException('Invoice not found');
        }

        // The upload wizard auto-receives goods, which used to make every
        // wizard invoice permanently undeletable. Instead of blocking, we
        // REVERSE the receipt — but only when none of the stock was sold.
        if (po) {
          if (po.paymentStatus === 'paid' || po.paymentStatus === 'partial') {
            throw new BadRequestException('Cannot delete invoice because payments were recorded against its purchase order');
          }

          const items = await tx
            .select()
            .from(purchaseItems)
            .where(eq(purchaseItems.purchaseOrderId, po.id));
          const anyReceived = items.some((i) => i.quantityReceived > 0);

          if (anyReceived) {
            // 1. Safety: every unit received must still be on the shelf.
            for (const item of items) {
              if (item.quantityReceived <= 0) continue;
              const [stock] = await tx
                .select()
                .from(stockItems)
                .where(and(eq(stockItems.productId, item.productId), eq(stockItems.storeId, po.storeId)))
                .limit(1);
              const available = stock?.quantityOnHand ?? 0;
              if (available < item.quantityReceived) {
                throw new ConflictException(
                  `Cannot delete: stock from this invoice has been sold or adjusted (product ${item.productId} — received ${item.quantityReceived}, only ${available} on hand). Reverse the sales first.`,
                );
              }
            }

            // 2. Safety: batches must be unconsumed (nothing sold from them).
            const batches = await tx
              .select()
              .from(stockBatches)
              .where(eq(stockBatches.purchaseOrderId, po.id));
            for (const b of batches) {
              if (b.quantityRemaining < b.quantityReceived) {
                throw new ConflictException(
                  'Cannot delete: stock batches from this invoice have been partially sold',
                );
              }
            }

            // 3. Reverse the receipt by what THIS PO's batches still hold —
            // never by quantityReceived. When several POs supplied the same
            // product, reversing the nominal received figure silently eats the
            // other POs' stock (this is what zeroed MUBAUNDI's on-hand in prod).
            const reversalByProduct = new Map<string, number>();
            for (const b of batches) {
              if (b.quantityRemaining <= 0) continue;
              reversalByProduct.set(
                b.productId,
                (reversalByProduct.get(b.productId) ?? 0) + b.quantityRemaining,
              );
            }
            for (const [productId, qty] of reversalByProduct) {
              reversedProductIds.add(productId);
              reversedStoreId = po.storeId;
              await tx
                .update(stockItems)
                .set({
                  quantityOnHand: sql`GREATEST(${stockItems.quantityOnHand} - ${qty}, 0)`,
                  lastMovementAt: new Date(),
                  updatedAt: new Date(),
                })
                .where(and(eq(stockItems.productId, productId), eq(stockItems.storeId, po.storeId)));
            }
            await tx
              .delete(stockMovements)
              .where(and(eq(stockMovements.referenceType, 'purchase'), eq(stockMovements.referenceId, po.id)));
            await tx.delete(stockBatches).where(eq(stockBatches.purchaseOrderId, po.id));
          }
        }

        // Products whose ENTIRE existence is this invoice are removed with
        // it. Primary rule: the product carries this PO's provenance stamp
        // (created_by_purchase_order_id — set by the wizard for items it
        // created). Legacy invoices predate the stamp, so unstamped items
        // fall back to a tight heuristic: primary supplier matches AND the
        // product was created within the same window as the PO AND it has
        // no other life (no other POs, sales, batches, movements…).
        // Existing products keep their catalog entry; only stock reverses.
        const poProducts = await tx
          .selectDistinct({ productId: purchaseItems.productId })
          .from(purchaseItems)
          .where(eq(purchaseItems.purchaseOrderId, po.id));
        for (const { productId } of poProducts) {
          if (!productId) continue;
          const [product] = await tx
            .select({
              id: products.id,
              createdByPurchaseOrderId: products.createdByPurchaseOrderId,
              primarySupplierId: products.primarySupplierId,
              createdAt: products.createdAt,
            })
            .from(products)
            .where(eq(products.id, productId))
            .limit(1);
          if (!product) continue;

          const stamped = product.createdByPurchaseOrderId === po.id;
          const legacyWizardCreated =
            !stamped &&
            product.createdByPurchaseOrderId === null &&
            product.primarySupplierId === po.supplierId &&
            po.createdAt != null &&
            Math.abs(product.createdAt.getTime() - po.createdAt.getTime()) < 60 * 60 * 1000;
          if (!stamped && !legacyWizardCreated) continue;

          const [otherPo, anySale, anyRefund, anyStorefront, anyTransfer, anyRx,
            anyBatch, anyMovement, anyForecast, anyCoPatternA, anyCoPatternB] = await Promise.all([
            tx.select({ id: purchaseItems.id }).from(purchaseItems)
              .where(and(eq(purchaseItems.productId, productId), ne(purchaseItems.purchaseOrderId, po.id))).limit(1),
            tx.select({ id: saleItems.id }).from(saleItems).where(eq(saleItems.productId, productId)).limit(1),
            tx.select({ id: refundItems.id }).from(refundItems).where(eq(refundItems.productId, productId)).limit(1),
            tx.select({ id: storefrontOrderItems.id }).from(storefrontOrderItems).where(eq(storefrontOrderItems.productId, productId)).limit(1),
            tx.select({ id: stockTransferItems.id }).from(stockTransferItems).where(eq(stockTransferItems.productId, productId)).limit(1),
            tx.select({ id: rxItems.id }).from(rxItems).where(eq(rxItems.productId, productId)).limit(1),
            tx.select({ id: stockBatches.id }).from(stockBatches).where(eq(stockBatches.productId, productId)).limit(1),
            tx.select({ id: stockMovements.id }).from(stockMovements).where(eq(stockMovements.productId, productId)).limit(1),
            tx.select({ id: demandForecasts.id }).from(demandForecasts).where(eq(demandForecasts.productId, productId)).limit(1),
            tx.select({ id: coPurchasePatterns.id }).from(coPurchasePatterns).where(eq(coPurchasePatterns.productAId, productId)).limit(1),
            tx.select({ id: coPurchasePatterns.id }).from(coPurchasePatterns).where(eq(coPurchasePatterns.productBId, productId)).limit(1),
          ]);
          const hasOtherLife = [
            otherPo, anySale, anyRefund, anyStorefront, anyTransfer, anyRx,
            anyBatch, anyMovement, anyForecast, anyCoPatternA, anyCoPatternB,
          ].some((rows) => rows.length > 0);
          if (hasOtherLife) continue;

          await tx.delete(stockAlerts).where(eq(stockAlerts.productId, productId));
          await tx.delete(stockItems).where(eq(stockItems.productId, productId));
          await tx.delete(products).where(eq(products.id, productId));
        }
      }

      // Delete the invoice
      await tx.delete(supplierInvoices).where(eq(supplierInvoices.id, id));

      // Delete the associated purchase order and its AP ledger entry
      if (invoice.purchaseOrderId) {
        await tx
          .delete(ledgerEntries)
          .where(
            and(
              eq(ledgerEntries.referenceType, 'purchase_invoice'),
              eq(ledgerEntries.referenceId, invoice.purchaseOrderId),
            ),
          );
        await tx.delete(purchaseOrders).where(eq(purchaseOrders.id, invoice.purchaseOrderId));
      }

      return {
        success: true,
        message: 'Invoice deleted — stock reversed, and any products this invoice created were removed',
      };
    });

    // Reversing a receipt can drop a product to/below its reorder point.
    if (reversedStoreId && reversedProductIds.size > 0) {
      await this.stockAlerts.evaluateProducts([...reversedProductIds], reversedStoreId);
    }

    return result;
  }

  // ── Check if invoice number already exists (for frontend pre-check) ─────────
  async checkInvoiceNumber(invoiceNumber: string, supplierId?: string) {
    if (!invoiceNumber || invoiceNumber.trim().length === 0) {
      return { exists: false };
    }
    const conditions = [eq(supplierInvoices.invoiceNumber, invoiceNumber.trim())];
    if (supplierId) {
      conditions.push(eq(supplierInvoices.supplierId, supplierId));
    }
    const [existing] = await this.db
      .select({
        id: supplierInvoices.id,
        supplierId: supplierInvoices.supplierId,
        invoiceNumber: supplierInvoices.invoiceNumber,
        supplierName: suppliers.name,
      })
      .from(supplierInvoices)
      .leftJoin(suppliers, eq(supplierInvoices.supplierId, suppliers.id))
      .where(and(...conditions))
      .limit(1);
    if (existing) {
      return {
        exists: true,
        supplierId: existing.supplierId,
        supplierName: existing.supplierName,
        invoiceNumber: existing.invoiceNumber,
      };
    }
    return { exists: false };
  }

  async listPurchaseOrders(storeId: string | null | undefined, query: PaginationDto) {
    const { page, limit } = query;
    const offset = (page - 1) * limit;
    const where = storeId && storeId !== 'all' ? eq(purchaseOrders.storeId, storeId) : undefined;

    const [data, [{ count }]] = await Promise.all([
      this.db.select({
        ...getTableColumns(purchaseOrders),
        approverName: sql<string>`concat(${staffProfile.firstName}, ' ', ${staffProfile.lastName})`,
        storeName: stores.name,
        storeCode: stores.code,
        storeCity: stores.city,
      })
      .from(purchaseOrders)
      .leftJoin(staffProfile, eq(purchaseOrders.approvedById, staffProfile.id))
      .leftJoin(stores, eq(purchaseOrders.storeId, stores.id))
      .where(where)
      .orderBy(desc(purchaseOrders.orderDate)).limit(limit).offset(offset),
      this.db.select({ count: sql<number>`count(*)` }).from(purchaseOrders).where(where),
    ]);
    return paginate(data, Number(count), page, limit);
  }

  async getPurchaseOrder(id: string, storeId?: string) {
    const conditions = [eq(purchaseOrders.id, id)];
    if (storeId) conditions.push(eq(purchaseOrders.storeId, storeId));
    const [po] = await this.db
      .select({
        ...getTableColumns(purchaseOrders),
        approverName: sql<string>`concat(${staffProfile.firstName}, ' ', ${staffProfile.lastName})`,
        storeName: stores.name,
        storeCode: stores.code,
        storeCity: stores.city,
      })
      .from(purchaseOrders)
      .leftJoin(staffProfile, eq(purchaseOrders.approvedById, staffProfile.id))
      .leftJoin(stores, eq(purchaseOrders.storeId, stores.id))
      .where(and(...conditions))
      .limit(1);
    if (!po) throw new NotFoundException('Purchase order not found');

    const items = await this.db
      .select({
        id: purchaseItems.id,
        productId: purchaseItems.productId,
        quantityOrdered: purchaseItems.quantityOrdered,
        quantityReceived: purchaseItems.quantityReceived,
        unitCostPesewas: purchaseItems.unitCostPesewas,
        totalCostPesewas: purchaseItems.totalCostPesewas,
        batchNumber: purchaseItems.batchNumber,
        sku: products.sku,
        name: products.name,
        unit: products.unit,
        packSize: products.packSize,
        sellingPricePesewas: products.sellingPricePesewas,
      })
      .from(purchaseItems)
      .leftJoin(products, eq(purchaseItems.productId, products.id))
      .where(eq(purchaseItems.purchaseOrderId, id));

    return { ...po, items };
  }

  // ── Update Purchase Order Items ───────────────────────────────────────────
  async updatePurchaseOrderItems(id: string, dto: UpdatePurchaseOrderItemsDto, updatedById: string, storeId?: string) {
    const [po] = await this.db.select().from(purchaseOrders).where(eq(purchaseOrders.id, id)).limit(1);
    if (!po || (storeId && po.storeId !== storeId)) throw new NotFoundException('Purchase order not found');

    const [invoice] = await this.db.select().from(supplierInvoices).where(eq(supplierInvoices.purchaseOrderId, id)).limit(1);

    const touchedProductIds = new Set<string>();
    await this.db.transaction(async (tx) => {
      let totalCostDiff = 0;
      
      for (const item of dto.items) {
        const [poItem] = await tx.select().from(purchaseItems).where(eq(purchaseItems.id, item.purchaseItemId)).limit(1);
        if (!poItem) continue;
        touchedProductIds.add(poItem.productId);
        touchedProductIds.add(item.productId);

        const productChanged = item.productId !== poItem.productId;
        const deltaQty = item.quantityReceived - poItem.quantityReceived;
        const oldTotalCost = poItem.totalCostPesewas;
        const newTotalCost = item.quantityReceived * item.unitCostPesewas;
        const deltaCost = newTotalCost - oldTotalCost;
        totalCostDiff += deltaCost;

        // 1. Update purchaseItem (including productId if re-linked)
        await tx.update(purchaseItems)
          .set({
            productId: item.productId,
            quantityOrdered: item.quantityReceived,
            quantityReceived: item.quantityReceived,
            unitCostPesewas: item.unitCostPesewas,
            totalCostPesewas: newTotalCost,
          })
          .where(eq(purchaseItems.id, item.purchaseItemId));

        // 2. Update Product name, cost price, and selling price (globally)
        const productUpdates: any = {
          name: item.name,
          costPricePesewas: item.unitCostPesewas,
          updatedAt: new Date(),
        };
        if (item.sellingPricePesewas !== undefined) {
          productUpdates.sellingPricePesewas = item.sellingPricePesewas;
        }
        if (item.unit !== undefined) {
          productUpdates.unit = item.unit;
        }
        if (item.packSize !== undefined) {
          productUpdates.packSize = item.packSize;
        }
        await tx.update(products).set(productUpdates).where(eq(products.id, item.productId));

        // 3. Update stockBatches, stockItems, and stockMovements
        if (productChanged || deltaQty !== 0 || item.unitCostPesewas !== poItem.unitCostPesewas) {
          const [batch] = await tx
            .select()
            .from(stockBatches)
            .where(and(eq(stockBatches.purchaseOrderId, id), eq(stockBatches.productId, poItem.productId)))
            .limit(1);

          if (batch) {
            const newQtyReceived = Math.max(0, batch.quantityReceived + deltaQty);
            const newQtyRemaining = Math.max(0, batch.quantityRemaining + deltaQty);
            await tx.update(stockBatches)
              .set({
                productId: item.productId,
                quantityReceived: newQtyReceived,
                quantityRemaining: newQtyRemaining,
                costPricePesewas: item.unitCostPesewas,
              })
              .where(eq(stockBatches.id, batch.id));

            await tx.update(stockMovements)
              .set({
                productId: item.productId,
                quantityChange: newQtyReceived,
                quantityAfter: sql`${stockMovements.quantityBefore} + ${newQtyReceived}`,
                costPricePesewas: item.unitCostPesewas,
              })
              .where(
                and(
                  eq(stockMovements.referenceType, 'purchase'),
                  eq(stockMovements.referenceId, id),
                  eq(stockMovements.batchId, batch.id),
                ),
              );
          }

          if (productChanged) {
            // Decrement old product's stock on hand
            if (poItem.quantityReceived > 0) {
              await tx.update(stockItems)
                .set({
                  quantityOnHand: sql`GREATEST(${stockItems.quantityOnHand} - ${poItem.quantityReceived}, 0)`,
                  lastMovementAt: new Date(),
                  updatedAt: new Date(),
                })
                .where(and(eq(stockItems.storeId, po.storeId), eq(stockItems.productId, poItem.productId)));
            }
            // Increment or insert new product's stock on hand
            const [newStockItem] = await tx
              .select()
              .from(stockItems)
              .where(and(eq(stockItems.storeId, po.storeId), eq(stockItems.productId, item.productId)))
              .limit(1);
            if (newStockItem) {
              await tx.update(stockItems)
                .set({
                  quantityOnHand: sql`${stockItems.quantityOnHand} + ${item.quantityReceived}`,
                  lastMovementAt: new Date(),
                  updatedAt: new Date(),
                })
                .where(eq(stockItems.id, newStockItem.id));
            } else {
              await tx.insert(stockItems).values({
                productId: item.productId,
                storeId: po.storeId,
                quantityOnHand: item.quantityReceived,
                lastMovementAt: new Date(),
              });
            }
          } else if (deltaQty !== 0) {
            const [stockItem] = await tx.select().from(stockItems).where(and(eq(stockItems.storeId, po.storeId), eq(stockItems.productId, item.productId))).limit(1);
            if (stockItem) {
              await tx.update(stockItems)
                .set({
                  quantityOnHand: sql`GREATEST(${stockItems.quantityOnHand} + ${deltaQty}, 0)`,
                  lastMovementAt: new Date(),
                  updatedAt: new Date(),
                })
                .where(eq(stockItems.id, stockItem.id));
            } else if (item.quantityReceived > 0) {
              await tx.insert(stockItems).values({
                productId: item.productId,
                storeId: po.storeId,
                quantityOnHand: item.quantityReceived,
                lastMovementAt: new Date(),
              });
            }
          }
        }
      }

      // 4. Update Purchase Order Totals
      let newPoTotal = po.totalPesewas + totalCostDiff;
      let newDiscountGhs = 0;
      
      if (dto.invoiceTotalGhs !== undefined) {
        newPoTotal = Math.round(dto.invoiceTotalGhs * 100);
      }
      if (dto.invoiceDiscountGhs !== undefined) {
        newDiscountGhs = Math.round(dto.invoiceDiscountGhs * 100);
      }
         
      const newPoSubtotal = po.subtotalPesewas + totalCostDiff;
      const newBalance = Math.max(0, newPoTotal - po.paidAmountPesewas);
      
      await tx.update(purchaseOrders)
        .set({
          totalPesewas: newPoTotal,
          subtotalPesewas: newPoSubtotal,
          balancePesewas: newBalance,
          paymentStatus: newBalance <= 0 ? 'paid' : (po.paidAmountPesewas > 0 ? 'partial' : 'pending'),
          updatedAt: sql`now()`
        })
        .where(eq(purchaseOrders.id, id));

      // 5. Update associated Supplier Invoice Totals
      if (invoice) {
        const newInvoiceBalance = Math.max(0, newPoTotal - invoice.paidAmountPesewas);
        await tx.update(supplierInvoices)
          .set({
            totalAmountPesewas: newPoTotal,
            balancePesewas: newInvoiceBalance,
            discountPesewas: dto.invoiceDiscountGhs !== undefined ? newDiscountGhs : invoice.discountPesewas,
            discountPercent: dto.invoiceDiscountPercent !== undefined ? dto.invoiceDiscountPercent : invoice.discountPercent,
            updatedAt: sql`now()`
          })
          .where(eq(supplierInvoices.id, invoice.id));
      }

      // 6. Sync Accounts Payable Ledger Entry if one exists for this PO
      await tx.update(ledgerEntries)
        .set({ amountPesewas: newPoTotal })
        .where(
          and(
            eq(ledgerEntries.referenceType, 'purchase_invoice'),
            eq(ledgerEntries.referenceId, id),
          ),
        );
    });

    // Edited quantities can take stock down to/below its reorder point.
    await this.stockAlerts.evaluateProducts([...touchedProductIds], po.storeId);

    return { success: true };
  }

  // ── Receive Goods ─────────────────────────────────────────────────────────
  async receiveGoods(dto: ReceiveGoodsDto, receivedById: string, storeId?: string) {
    const [po] = await this.db
      .select()
      .from(purchaseOrders)
      .where(eq(purchaseOrders.id, dto.purchaseOrderId))
      .limit(1);
    if (!po || (storeId && po.storeId !== storeId)) throw new NotFoundException('Purchase order not found');

    const receivedBatches: string[] = [];
    const touchedProducts = new Set<string>();
    await this.db.transaction(async (tx) => {
      for (const received of dto.items) {
        const [poItem] = await tx
          .select()
          .from(purchaseItems)
          .where(eq(purchaseItems.id, received.purchaseItemId))
          .limit(1);

        if (!poItem) continue;

        await tx
          .update(purchaseItems)
          .set({ quantityReceived: sql`${purchaseItems.quantityReceived} + ${received.quantityReceived}` })
          .where(eq(purchaseItems.id, received.purchaseItemId));

        const [batch] = await tx.insert(stockBatches).values({
          productId: poItem.productId,
          storeId: po.storeId,
          supplierId: po.supplierId,
          purchaseOrderId: po.id,
          batchNumber: received.batchNumber ?? poItem.batchNumber,
          quantityReceived: received.quantityReceived,
          quantityRemaining: received.quantityReceived,
          costPricePesewas: poItem.unitCostPesewas,
          expiryDate: received.expiryDate ?? poItem.expiryDate,
        }).returning();
        receivedBatches.push(batch.id);
        touchedProducts.add(poItem.productId);

        const [existing] = await tx
          .select()
          .from(stockItems)
          .where(and(eq(stockItems.productId, poItem.productId), eq(stockItems.storeId, po.storeId)))
          .limit(1);

        const qtyBefore = existing?.quantityOnHand ?? 0;
        const qtyAfter = qtyBefore + received.quantityReceived;

        if (existing) {
          await tx
            .update(stockItems)
            .set({ quantityOnHand: qtyAfter, lastMovementAt: new Date(), updatedAt: new Date() })
            .where(and(eq(stockItems.productId, poItem.productId), eq(stockItems.storeId, po.storeId)));
        } else {
          await tx.insert(stockItems).values({
            productId: poItem.productId,
            storeId: po.storeId,
            quantityOnHand: qtyAfter,
            lastMovementAt: new Date(),
          });
        }

        await tx.insert(stockMovements).values({
          productId: poItem.productId,
          storeId: po.storeId,
          batchId: batch.id,
          type: 'purchase_in',
          quantityChange: received.quantityReceived,
          quantityBefore: qtyBefore,
          quantityAfter: qtyAfter,
          costPricePesewas: poItem.unitCostPesewas,
          referenceType: 'purchase',
          referenceId: po.id,
          performedById: receivedById,
        });
      }

      const allItems = await tx
        .select()
        .from(purchaseItems)
        .where(eq(purchaseItems.purchaseOrderId, po.id));

      const fullyReceived = allItems.every((i) => i.quantityReceived >= i.quantityOrdered);
      const anyReceived = allItems.some((i) => i.quantityReceived > 0);

      await tx
        .update(purchaseOrders)
        .set({
          status: fullyReceived ? 'received' : anyReceived ? 'partial' : 'acknowledged',
          deliveredAt: fullyReceived ? new Date() : undefined,
          updatedAt: new Date(),
        })
        .where(eq(purchaseOrders.id, po.id));

      // Accounting sync — record the Accounts Payable liability when goods are
      // received, but only if no AP entry exists yet (approval may have written one).
      const existingAp = await tx
        .select({ id: ledgerEntries.id })
        .from(ledgerEntries)
        .where(
          and(
            eq(ledgerEntries.referenceType, 'purchase_invoice'),
            eq(ledgerEntries.referenceId, po.id),
          ),
        )
        .limit(1);

      if (existingAp.length === 0) {
        await tx.insert(ledgerEntries).values({
          storeId: po.storeId,
          entryType: 'credit', // Liability increases (non-cash — excluded from cash flow)
          category: 'cost_of_goods',
          amountPesewas: po.totalPesewas,
          description: `Goods Received (AP) - PO #${po.poNumber}`,
          referenceType: 'purchase_invoice',
          referenceId: po.id,
          performedById: receivedById,
        });
      }
    });

    // Receiving stock can clear low/out-of-stock alerts and create expiry ones.
    await this.stockAlerts.evaluateProducts([...touchedProducts], po.storeId);
    for (const batchId of receivedBatches) {
      await this.stockAlerts.evaluateBatch(batchId);
    }

    return { success: true, purchaseOrderId: po.id };
  }

  async payPurchaseOrder(id: string, dto: PayPurchaseOrderDto, staffId: string, storeId?: string) {
    const [po] = await this.db
      .select()
      .from(purchaseOrders)
      .where(eq(purchaseOrders.id, id))
      .limit(1);

    if (!po || (storeId && po.storeId !== storeId)) throw new NotFoundException('Purchase order not found');
    if (po.status === 'cancelled') {
      throw new BadRequestException('Cannot pay a cancelled purchase order');
    }
    if (po.balancePesewas <= 0) {
      throw new BadRequestException('Purchase order is already fully paid');
    }
    if (dto.amountPesewas > po.balancePesewas) {
      throw new BadRequestException(`Payment amount cannot exceed balance of ${po.balancePesewas} pesewas`);
    }

    const newPaidAmount = po.paidAmountPesewas + dto.amountPesewas;
    const newBalance = Math.max(0, po.totalPesewas - newPaidAmount);
    const newStatus = newBalance === 0 ? 'paid' : 'partial';

    return await this.db.transaction(async (tx) => {
      // 1. Update PO balances
      await tx
        .update(purchaseOrders)
        .set({
          paidAmountPesewas: newPaidAmount,
          balancePesewas: newBalance,
          paymentStatus: newStatus,
          updatedAt: new Date(),
        })
        .where(eq(purchaseOrders.id, id));

      // 2. Sync associated Supplier Invoice balances and record invoicePayment
      const [invoice] = await tx
        .select()
        .from(supplierInvoices)
        .where(eq(supplierInvoices.purchaseOrderId, id))
        .limit(1);

      if (invoice) {
        const invNewPaid = invoice.paidAmountPesewas + dto.amountPesewas;
        const invNewBalance = Math.max(0, invoice.totalAmountPesewas - invNewPaid);
        await tx
          .update(supplierInvoices)
          .set({
            paidAmountPesewas: invNewPaid,
            balancePesewas: invNewBalance,
            updatedAt: new Date(),
          })
          .where(eq(supplierInvoices.id, invoice.id));

        await tx.insert(invoicePayments).values({
          invoiceId: invoice.id,
          paidById: staffId,
          amountPesewas: dto.amountPesewas,
          method: dto.paymentMethod,
          reference: dto.reference,
          notes: dto.notes,
        });
      }

      // 3. Ledger Entry — single debit (cash outflow). referenceId is a UUID
      // column — store the PO id; the free-text reference goes in description.
      await tx.insert(ledgerEntries).values({
        storeId: po.storeId,
        entryType: 'debit',
        category: 'expense',
        amountPesewas: dto.amountPesewas,
        referenceType: 'SUPPLIER_PAYMENT',
        referenceId: po.id,
        description: `Supplier Payment (Cash Outflow) for PO ${po.poNumber} via ${dto.paymentMethod.toUpperCase()}${dto.reference ? ` — ref ${dto.reference}` : ''}`,
        performedById: staffId,
      });

      return {
        success: true,
        purchaseOrderId: po.id,
        paidAmountPesewas: newPaidAmount,
        balancePesewas: newBalance,
        paymentStatus: newStatus,
      };
    });
  }

  async approvePurchaseOrder(id: string, staffId: string, storeId?: string, notes?: string, items?: { productId: string, sellingPricePesewas: number }[]) {
    const [po] = await this.db
      .select()
      .from(purchaseOrders)
      .where(eq(purchaseOrders.id, id))
      .limit(1);

    if (!po || (storeId && po.storeId !== storeId)) throw new NotFoundException('Purchase order not found');

    const createdBatches: string[] = [];
    const touchedProducts = new Set<string>();
    const result = await this.db.transaction(async (tx) => {
      // Sync edited prices to products
      if (items && items.length > 0) {
        for (const item of items) {
          await tx
            .update(products)
            .set({ sellingPricePesewas: item.sellingPricePesewas, updatedAt: new Date() })
            .where(eq(products.id, item.productId));
        }
      }

      const poItems = await tx
        .select()
        .from(purchaseItems)
        .where(eq(purchaseItems.purchaseOrderId, id));

      const existingBatches = await tx
        .select({ id: stockBatches.id })
        .from(stockBatches)
        .where(eq(stockBatches.purchaseOrderId, id))
        .limit(1);

      // Only create stock records on first approval (avoid double-receiving)
      if (existingBatches.length === 0) {
        for (const item of poItems) {
          const receiveQty = item.quantityReceived > 0 ? item.quantityReceived : item.quantityOrdered;
          if (receiveQty <= 0) continue;

          // If we are auto-receiving on approval, persist the received quantity
          if (item.quantityReceived === 0) {
            await tx
              .update(purchaseItems)
              .set({ quantityReceived: receiveQty })
              .where(eq(purchaseItems.id, item.id));
          }

          const [batch] = await tx.insert(stockBatches).values({
            productId: item.productId,
            storeId: po.storeId,
            supplierId: po.supplierId,
            purchaseOrderId: po.id,
            batchNumber: item.batchNumber ?? `B-${Date.now().toString(36).toUpperCase()}`,
            quantityReceived: receiveQty,
            quantityRemaining: receiveQty,
            costPricePesewas: item.unitCostPesewas,
            expiryDate: item.expiryDate,
          }).returning();
          createdBatches.push(batch.id);
          touchedProducts.add(item.productId);

          const [existing] = await tx
            .select()
            .from(stockItems)
            .where(and(eq(stockItems.productId, item.productId), eq(stockItems.storeId, po.storeId)))
            .limit(1);

          const qtyBefore = existing?.quantityOnHand ?? 0;
          const qtyAfter = qtyBefore + receiveQty;

          if (existing) {
            await tx
              .update(stockItems)
              .set({ quantityOnHand: qtyAfter, lastMovementAt: new Date(), updatedAt: new Date() })
              .where(and(eq(stockItems.productId, item.productId), eq(stockItems.storeId, po.storeId)));
          } else {
            await tx.insert(stockItems).values({
              productId: item.productId,
              storeId: po.storeId,
              quantityOnHand: qtyAfter,
              lastMovementAt: new Date(),
            });
          }

          await tx.insert(stockMovements).values({
            productId: item.productId,
            storeId: po.storeId,
            batchId: batch.id,
            type: 'purchase_in',
            quantityChange: receiveQty,
            quantityBefore: qtyBefore,
            quantityAfter: qtyAfter,
            costPricePesewas: item.unitCostPesewas,
            referenceType: 'purchase',
            referenceId: po.id,
            performedById: staffId,
            notes: notes ?? undefined,
          });
        }
      }

      const updatedPoItems = await tx
        .select()
        .from(purchaseItems)
        .where(eq(purchaseItems.purchaseOrderId, id));

      const fullyReceived = updatedPoItems.every((i) => i.quantityReceived >= i.quantityOrdered);

      const [approved] = await tx
        .update(purchaseOrders)
        .set({
          approvedById: staffId,
          status: 'invoiced', // Approved and ready for payment
          deliveredAt: fullyReceived ? (po.deliveredAt ?? new Date()) : undefined,
          updatedAt: new Date(),
        })
        .where(eq(purchaseOrders.id, id))
        .returning();

      // Mark linked supplier invoice as confirmed
      await tx
        .update(supplierInvoices)
        .set({
          ocrConfirmed: true,
          confirmedById: staffId,
          updatedAt: new Date(),
        })
        .where(eq(supplierInvoices.purchaseOrderId, id));

      // Ledger Entry (Record / Sync Accounts Payable / Cost of Goods)
      const existingAp = await tx
        .select({ id: ledgerEntries.id })
        .from(ledgerEntries)
        .where(
          and(
            eq(ledgerEntries.referenceType, 'purchase_invoice'),
            eq(ledgerEntries.referenceId, po.id),
          ),
        )
        .limit(1);

      if (existingAp.length === 0) {
        await tx.insert(ledgerEntries).values({
          storeId: po.storeId,
          entryType: 'credit', // Liability increases
          category: 'cost_of_goods',
          amountPesewas: approved.totalPesewas,
          description: `Invoice Approved (AP) - PO #${po.poNumber}`,
          referenceType: 'purchase_invoice',
          referenceId: po.id,
          performedById: staffId,
        });
      } else {
        await tx
          .update(ledgerEntries)
          .set({
            amountPesewas: approved.totalPesewas,
            description: `Invoice Approved (AP) - PO #${po.poNumber}`,
          })
          .where(eq(ledgerEntries.id, existingAp[0].id));
      }

      return { ...approved, items: updatedPoItems };
    });

    // First approval auto-receives the order — refresh stock and expiry alerts.
    await this.stockAlerts.evaluateProducts([...touchedProducts], po.storeId);
    for (const batchId of createdBatches) {
      await this.stockAlerts.evaluateBatch(batchId);
    }

    return result;
  }

  async rejectPurchaseOrder(id: string, staffId: string, storeId?: string, notes?: string) {
    const [existingPo] = await this.db
      .select()
      .from(purchaseOrders)
      .where(
        storeId
          ? and(eq(purchaseOrders.id, id), eq(purchaseOrders.storeId, storeId))
          : eq(purchaseOrders.id, id),
      )
      .limit(1);

    if (!existingPo) throw new NotFoundException('Purchase order not found');
    if (existingPo.paidAmountPesewas > 0 || existingPo.paymentStatus === 'paid' || existingPo.paymentStatus === 'partial') {
      throw new BadRequestException('Cannot reject a purchase order that already has payments recorded');
    }

    const reversedProductIds = new Set<string>();
    const result = await this.db.transaction(async (tx) => {
      // Reverse any auto-received stock batches that have not been sold
      const batches = await tx
        .select()
        .from(stockBatches)
        .where(eq(stockBatches.purchaseOrderId, existingPo.id));

      const reversalByProduct = new Map<string, number>();
      for (const b of batches) {
        if (b.quantityRemaining <= 0) continue;
        reversalByProduct.set(
          b.productId,
          (reversalByProduct.get(b.productId) ?? 0) + b.quantityRemaining,
        );
      }

      for (const [productId, qty] of reversalByProduct) {
        reversedProductIds.add(productId);
        await tx
          .update(stockItems)
          .set({
            quantityOnHand: sql`GREATEST(${stockItems.quantityOnHand} - ${qty}, 0)`,
            lastMovementAt: new Date(),
            updatedAt: new Date(),
          })
          .where(and(eq(stockItems.productId, productId), eq(stockItems.storeId, existingPo.storeId)));
      }

      if (batches.length > 0) {
        await tx
          .delete(stockMovements)
          .where(and(eq(stockMovements.referenceType, 'purchase'), eq(stockMovements.referenceId, existingPo.id)));
        await tx.delete(stockBatches).where(eq(stockBatches.purchaseOrderId, existingPo.id));
        await tx
          .update(purchaseItems)
          .set({ quantityReceived: 0 })
          .where(eq(purchaseItems.purchaseOrderId, existingPo.id));
      }

      // Remove AP ledger entry for rejected PO
      await tx
        .delete(ledgerEntries)
        .where(
          and(
            eq(ledgerEntries.referenceType, 'purchase_invoice'),
            eq(ledgerEntries.referenceId, existingPo.id),
          ),
        );

      // Zero out invoice balance on rejection
      await tx
        .update(supplierInvoices)
        .set({
          balancePesewas: 0,
          ocrConfirmed: false,
          updatedAt: new Date(),
        })
        .where(eq(supplierInvoices.purchaseOrderId, existingPo.id));

      const [po] = await tx
        .update(purchaseOrders)
        .set({
          approvedById: null,
          status: 'cancelled',
          balancePesewas: 0,
          notes: notes ? `${existingPo.notes ? existingPo.notes + ' | ' : ''}Rejected: ${notes}` : existingPo.notes,
          updatedAt: new Date(),
        })
        .where(eq(purchaseOrders.id, existingPo.id))
        .returning();

      return po;
    });

    // Rejecting an auto-received order removes its stock — re-check alerts.
    if (reversedProductIds.size > 0) {
      await this.stockAlerts.evaluateProducts([...reversedProductIds], existingPo.storeId);
    }

    return result;
  }
}
