import {
  Injectable,
  Inject,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { eq, and, ne, ilike, or, lte, gte, sql, desc, asc, inArray } from 'drizzle-orm';
import { DRIZZLE, DrizzleDB } from '../../database/database.module';
import { StockAlertsService } from './stock-alerts.service';
import {
  products,
  categories,
  stockItems,
  stockBatches,
  stockMovements,
  stockAlerts,
  stores,
  staffProfile,
  auditLogs,
  suppliers,
  purchaseItems,
  purchaseOrders,
} from '../../database/schema';
import { paginate, PaginationDto } from '../../common/dto/pagination.dto';
import { resolveStorefrontStoreId } from '../../common/utils/storefront-store';
// Value import, not `import type`: the constructor param type is read from
// decorator metadata at runtime, and an erased import resolves to `Function`.
import { ConfigService } from '@nestjs/config';
import type {
  CreateProductDto,
  UpdateProductDto,
  StockAdjustmentDto,
  CreateBatchDto,
  CreateCategoryDto,
} from './dto/inventory.dto';
import { titleCase } from '../../common/utils/normalize';
import { fallbackSku, generateSku, normaliseSku } from '../../common/utils/sku';

const CATEGORY_SLUG_ALIASES: Record<string, string[]> = {
  vitamins: ['vitamins-minerals', 'vitamins'],
  supplements: ['supplements-wellness', 'supplements'],
  cosmetics: ['beauty-skin', 'skincare-lotions', 'cosmetics'],
  beauty: ['beauty-skin'],
  skincare: ['skincare-lotions', 'beauty-skin'],
  'children-health': ['childrens-health'],
  omega: ['omega-fish-oils'],
  protein: ['protein-sports'],
  sports: ['protein-sports'],
  digestive: ['digestive-health'],
  immune: ['immune-support'],
};

@Injectable()
export class InventoryService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly stockAlerts: StockAlertsService,
    private readonly config: ConfigService,
  ) {}

  // ── Categories ────────────────────────────────────────────────────────────
  async getCategories() {
    return this.db.select().from(categories).where(eq(categories.isActive, true)).orderBy(asc(categories.sortOrder), asc(categories.name)).limit(500);
  }

  async getPublicCategories() {
    return this.db.select().from(categories).where(eq(categories.isActive, true)).orderBy(asc(categories.sortOrder), asc(categories.name)).limit(500);
  }

  // Minimal public store directory — used by the storefront (pickup/transfer
  // UI). No internal fields, only what a customer-facing page needs.
  async getPublicStores() {
    return this.db
      .select({
        id: stores.id,
        code: stores.code,
        name: stores.name,
        address: stores.address,
        city: stores.city,
        phone: stores.phone,
        email: stores.email,
      })
      .from(stores)
      .where(eq(stores.status, 'active'))
      .orderBy(asc(stores.name));
  }

  async getPublicCategoryBySlug(slug: string) {
    const targetSlugs = CATEGORY_SLUG_ALIASES[slug.toLowerCase()] ?? [slug];
    const [cat] = await this.db
      .select()
      .from(categories)
      .where(and(inArray(categories.slug, targetSlugs), eq(categories.isActive, true)))
      .limit(1);
    if (!cat) throw new NotFoundException('Category not found');
    return cat;
  }

  async createCategory(dto: CreateCategoryDto) {
    const [cat] = await this.db.insert(categories).values(dto).returning();
    return cat;
  }

  // ── Products ──────────────────────────────────────────────────────────────
  async searchInvoiceProducts(storeId: string, query: string) {
    const term = query.trim();
    if (!term) return [];
    return this.db.select({
      id: products.id,
      name: products.name,
      sku: products.sku,
      sellingPricePesewas: products.sellingPricePesewas,
      stockOnHand: stockItems.quantityOnHand,
    }).from(products)
      .innerJoin(stockItems, and(eq(stockItems.productId, products.id), eq(stockItems.storeId, storeId)))
      .where(and(eq(products.status, 'active'), or(ilike(products.name, `%${term}%`), ilike(products.sku, `%${term}%`))))
      .orderBy(asc(products.name))
      .limit(30);
  }

  async getProducts(storeId: string, query: PaginationDto & { type?: string; categoryId?: string; status?: 'active' | 'inactive' | 'discontinued'; stock?: 'in_stock' | 'out_of_stock'; lowStock?: boolean }) {
    const { page, limit, search, sortBy, sortOrder, type, categoryId, status, stock, lowStock } = query;
    const offset = (page - 1) * limit;

    const conditions: ReturnType<typeof eq>[] = [];

    if (search) {
      conditions.push(
        or(
          ilike(products.name, `%${search}%`),
          ilike(products.sku, `%${search}%`),
          ilike(products.barcode, `%${search}%`),
          ilike(products.brand ?? '', `%${search}%`),
          ilike(products.genericName ?? '', `%${search}%`),
        ) as ReturnType<typeof eq>,
      );
    }
    if (type) conditions.push(eq(products.type, type as any));
    if (categoryId) conditions.push(eq(products.categoryId, categoryId));
    if (status) conditions.push(eq(products.status, status));

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    let query$ = this.db
      .select({
        product: products,
        category: categories,
        stockItem: stockItems,
        supplierName: suppliers.name,
        supplierId: products.primarySupplierId,
      })
      .from(products)
      .leftJoin(categories, eq(products.categoryId, categories.id))
      .leftJoin(suppliers, eq(products.primarySupplierId, suppliers.id))
      .leftJoin(stockItems, and(
        eq(stockItems.productId, products.id),
        eq(stockItems.storeId, storeId),
      ));

    let countQuery$ = this.db
      .select({ count: sql<number>`count(distinct ${products.id})` })
      .from(products);

    const finalConditions: any[] = [...conditions];
    if (lowStock) {
      finalConditions.push(lte(stockItems.quantityOnHand, products.reorderPoint));
    }
    if (stock === 'in_stock') {
      finalConditions.push(gte(stockItems.quantityOnHand, 1));
    }
    if (stock === 'out_of_stock') {
      finalConditions.push(lte(stockItems.quantityOnHand, 0));
    }
    if (lowStock || stock) {
      countQuery$ = countQuery$.leftJoin(stockItems, and(
        eq(stockItems.productId, products.id),
        eq(stockItems.storeId, storeId),
      )) as any;
    }
    const finalWhereClause = finalConditions.length > 0 ? and(...finalConditions) : undefined;
    
    if (finalWhereClause) {
      query$ = query$.where(finalWhereClause) as any;
      countQuery$ = countQuery$.where(finalWhereClause) as any;
    }

    const [data, countResult] = await Promise.all([
      query$.limit(limit).offset(offset),
      countQuery$,
    ]);

    const count = Number(countResult[0]?.count ?? 0);

    // Fallback: products without a primary supplier resolve to the supplier on
    // their most recent purchase order at this store (single batched query —
    // purchase_item.product_id is unindexed, so per-row subqueries time out).
    const missingSupplierProductIds = [...new Set(
      data.filter((r) => !r.product.primarySupplierId).map((r) => r.product.id),
    )];
    const lastPurchaseSupplier = new Map<string, { supplierId: string; supplierName: string }>();
    if (missingSupplierProductIds.length > 0) {
      const poRows = await this.db
        .select({
          productId: purchaseItems.productId,
          supplierId: purchaseOrders.supplierId,
          supplierName: suppliers.name,
          createdAt: purchaseOrders.createdAt,
        })
        .from(purchaseItems)
        .innerJoin(purchaseOrders, eq(purchaseItems.purchaseOrderId, purchaseOrders.id))
        .innerJoin(suppliers, eq(purchaseOrders.supplierId, suppliers.id))
        .where(and(
          inArray(purchaseItems.productId, missingSupplierProductIds),
          eq(purchaseOrders.storeId, storeId),
        ))
        .orderBy(desc(purchaseOrders.createdAt));
      for (const r of poRows) {
        if (!lastPurchaseSupplier.has(r.productId)) {
          lastPurchaseSupplier.set(r.productId, { supplierId: r.supplierId, supplierName: r.supplierName });
        }
      }
    }

    const mappedData = data.map(row => {
      const fallback = lastPurchaseSupplier.get(row.product.id);
      return {
      ...row.product,
      category: row.category?.name ?? null,
      categoryName: row.category?.name ?? null,
      categorySlug: row.category?.slug ?? null,
      categoryId: row.product.categoryId,
      categoryObj: row.category ?? null,
      supplierName: row.supplierName ?? fallback?.supplierName ?? null,
      supplierId: row.supplierId ?? fallback?.supplierId ?? null,
      quantity: row.stockItem?.quantityOnHand ?? 0,
      stockLevel: row.stockItem?.quantityOnHand ?? 0,
      };
    });

    const uniqueData = Array.from(new Map(mappedData.map(item => [item.id, item])).values());

    return paginate(uniqueData, count, page, limit);
  }

  async getPublicProducts(
    query: PaginationDto & {
      type?: string;
      categoryId?: string;
      categorySlug?: string;
      brand?: string;
      maxPrice?: number;
      featured?: boolean;
      bestseller?: boolean;
      inStock?: boolean;
      sort?: 'featured' | 'price-asc' | 'price-desc' | 'rating' | 'newest';
    },
  ) {
    const {
      page = 1, limit = 20, search, type, categoryId, categorySlug,
      brand, maxPrice, featured, bestseller, inStock, sort,
    } = query;
    const offset = (page - 1) * limit;

    const conditions: any[] = [eq(products.status, 'active')];
    if (search) {
      conditions.push(
        or(
          ilike(products.name, `%${search}%`),
          ilike(products.brand ?? '', `%${search}%`),
          ilike(products.sku, `%${search}%`),
          ilike(products.genericName ?? '', `%${search}%`),
        ),
      );
    }
    if (type) conditions.push(eq(products.type, type as any));
    if (categoryId) conditions.push(eq(products.categoryId, categoryId));
    if (categorySlug) {
      const aliases = CATEGORY_SLUG_ALIASES[categorySlug.toLowerCase()] ?? [categorySlug];
      conditions.push(inArray(categories.slug, aliases));
    }
    if (brand) conditions.push(eq(products.brand, brand));
    if (typeof maxPrice === 'number') conditions.push(lte(products.sellingPricePesewas, maxPrice));
    if (featured) conditions.push(eq(products.isFeatured, true));
    if (bestseller) conditions.push(eq(products.isBestseller, true));

    const whereClause = and(...conditions);

    // Stock advertised on the storefront is the stock of the ONE store that
    // fulfils online orders — the same store POST /storefront/orders reserves
    // from. Summing every branch here used to advertise units we could not
    // ship, so checkout failed on products that looked in stock.
    const fulfilmentStoreId = await resolveStorefrontStoreId(this.db, this.config);

    let query$ = this.db
      .select({
        product: products,
        category: categories,
        stockTotal: sql<number>`COALESCE(SUM(${stockItems.quantityOnHand}), 0)::int`,
      })
      .from(products)
      .leftJoin(categories, eq(products.categoryId, categories.id))
      .leftJoin(
        stockItems,
        fulfilmentStoreId
          ? and(eq(stockItems.productId, products.id), eq(stockItems.storeId, fulfilmentStoreId))
          : eq(stockItems.productId, products.id),
      )
      .where(whereClause)
      .groupBy(products.id, categories.id)
      .$dynamic();
    // $dynamic lets us append .having()/.orderBy() conditionally

    if (inStock) {
      query$ = query$.having(sql`COALESCE(SUM(${stockItems.quantityOnHand}), 0) > 0`);
    }

    switch (sort) {
      case 'price-asc':
        query$ = query$.orderBy(asc(products.sellingPricePesewas));
        break;
      case 'price-desc':
        query$ = query$.orderBy(desc(products.sellingPricePesewas));
        break;
      case 'rating':
        query$ = query$.orderBy(desc(products.rating));
        break;
      case 'newest':
        query$ = query$.orderBy(desc(products.createdAt));
        break;
      default:
        // Shop default: buyable products first, then curated, then newest —
        // keeps pages of out-of-stock items off the storefront's first view.
        query$ = query$.orderBy(
          sql`(COALESCE(SUM(${stockItems.quantityOnHand}), 0) > 0) DESC`,
          desc(products.isFeatured),
          desc(products.createdAt),
        );
    }
    query$ = query$.limit(limit).offset(offset);

    const countQuery$ = inStock
      ? this.db
          .select({ count: sql<number>`count(*)` })
          .from(
            this.db
              .select({ id: products.id })
              .from(products)
              .leftJoin(categories, eq(products.categoryId, categories.id))
              .leftJoin(
                stockItems,
                fulfilmentStoreId
                  ? and(eq(stockItems.productId, products.id), eq(stockItems.storeId, fulfilmentStoreId))
                  : eq(stockItems.productId, products.id),
              )
              .where(whereClause)
              .groupBy(products.id)
              .having(sql`COALESCE(SUM(${stockItems.quantityOnHand}), 0) > 0`)
              .as('in_stock_products'),
          )
      : this.db
          .select({ count: sql<number>`count(*)` })
          .from(products)
          .leftJoin(categories, eq(products.categoryId, categories.id))
          .where(whereClause);

    const [data, countResult] = await Promise.all([query$, countQuery$]);

    const mappedData = data.map((row: any) => ({
      ...row.product,
      category: row.category?.name ?? null,
      categoryName: row.category?.name ?? null,
      categorySlug: row.category?.slug ?? null,
      categoryId: row.product.categoryId,
      categoryObj: row.category ?? null,
      quantity: Number(row.stockTotal ?? 0),
      stockLevel: Number(row.stockTotal ?? 0),
    }));

    return paginate(mappedData, Number(countResult[0]?.count ?? 0), page, limit);
  }

  async getBrands() {
    const rows = await this.db
      .selectDistinct({ brand: products.brand })
      .from(products)
      .where(and(eq(products.status, 'active')))
      .limit(500);
    return rows.map((r) => r.brand).filter((b): b is string => !!b).sort();
  }

  async getProductById(id: string) {
    const [product] = await this.db
      .select()
      .from(products)
      .where(eq(products.id, id))
      .limit(1);
    if (!product) throw new NotFoundException('Product not found');
    return product;
  }

  /** Staff catalog detail: product + category + live stock in the caller's
   *  effective branch, so the admin editor never has to stitch three requests. */
  async getProductDetail(id: string, storeId: string) {
    const [row] = await this.db
      .select({ product: products, category: categories, stockItem: stockItems })
      .from(products)
      .leftJoin(categories, eq(products.categoryId, categories.id))
      .leftJoin(stockItems, and(
        eq(stockItems.productId, products.id),
        eq(stockItems.storeId, storeId),
      ))
      .where(eq(products.id, id))
      .limit(1);
    if (!row) throw new NotFoundException('Product not found');
    return {
      ...row.product,
      category: row.category?.name ?? null,
      categoryName: row.category?.name ?? null,
      categorySlug: row.category?.slug ?? null,
      quantity: row.stockItem?.quantityOnHand ?? 0,
      stockLevel: row.stockItem?.quantityOnHand ?? 0,
    };
  }

  async getPublicProductById(id: string) {
    return this.getProductById(id);
  }

  async getPublicProductBySlug(slugOrId: string) {
    // Storefront cards link slug-less products to /product/[uuid] — accept both
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(slugOrId);
    // Same store as the catalogue list and the checkout reservation.
    const fulfilmentStoreId = await resolveStorefrontStoreId(this.db, this.config);
    const [row] = await this.db
      .select({
        product: products,
        category: categories,
        stockTotal: sql<number>`COALESCE(SUM(${stockItems.quantityOnHand}), 0)::int`,
      })
      .from(products)
      .leftJoin(categories, eq(products.categoryId, categories.id))
      .leftJoin(
        stockItems,
        fulfilmentStoreId
          ? and(eq(stockItems.productId, products.id), eq(stockItems.storeId, fulfilmentStoreId))
          : eq(stockItems.productId, products.id),
      )
      .where(isUuid ? or(eq(products.id, slugOrId), eq(products.slug, slugOrId)) : eq(products.slug, slugOrId))
      .groupBy(products.id, categories.id)
      .limit(1);
    if (!row) throw new NotFoundException('Product not found');
    return {
      ...row.product,
      category: row.category?.name ?? null,
      categoryName: row.category?.name ?? null,
      categorySlug: row.category?.slug ?? null,
      quantity: Number(row.stockTotal ?? 0),
      stockLevel: Number(row.stockTotal ?? 0),
    };
  }

  async getProductByBarcode(barcode: string) {
    const [product] = await this.db
      .select()
      .from(products)
      .where(eq(products.barcode, barcode))
      .limit(1);
    if (!product) throw new NotFoundException('Product not found');
    return product;
  }

  // ── Slug helpers ──────────────────────────────────────────────────────────
  private slugify(text: string): string {
    return text
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 200);
  }

  private async generateUniqueSlug(name: string, excludeId?: string): Promise<string> {
    const base = this.slugify(name) || `product-${Date.now().toString(36)}`;
    let slug = base;
    let counter = 2;
    for (;;) {
      const [existing] = await this.db
        .select({ id: products.id })
        .from(products)
        .where(eq(products.slug, slug))
        .limit(1);
      if (!existing || existing.id === excludeId) return slug;
      slug = `${base}-${counter++}`;
    }
  }

  // ── SKU helpers ───────────────────────────────────────────────────────────
  private async findProductIdBySku(sku: string): Promise<string | null> {
    const [existing] = await this.db
      .select({ id: products.id })
      .from(products)
      .where(sql`upper(btrim(${products.sku})) = ${sku}`)
      .limit(1);
    return existing?.id ?? null;
  }

  private async generateUniqueSku(name: string): Promise<string> {
    for (let attempt = 0; attempt < 10; attempt++) {
      const candidate = generateSku(name);
      if (!(await this.findProductIdBySku(candidate))) return candidate;
    }
    return fallbackSku(name);
  }

  // Drizzle wraps driver errors (DrizzleQueryError.cause), so read either level.
  private uniqueViolationConstraint(error: unknown): string | null {
    const err = error as {
      code?: string;
      constraint?: string;
      cause?: { code?: string; constraint?: string };
    };
    const source = err?.code === '23505' ? err : err?.cause;
    if (source?.code !== '23505') return null;
    return source.constraint ?? '';
  }

  private isSkuUniqueViolation(error: unknown): boolean {
    // `product_sku_unique` (exact) or `product_sku_upper_unique` (case-insensitive).
    // Any other constraint (e.g. slug) keeps its original error.
    return /sku/i.test(this.uniqueViolationConstraint(error) ?? '');
  }

  async createProduct(dto: CreateProductDto, storeId?: string, staffId?: string) {
    const name = titleCase(dto.name);
    const requestedSku = normaliseSku(dto.sku);

    if (requestedSku) {
      const existing = await this.findProductIdBySku(requestedSku);
      if (existing) {
        throw new ConflictException(`SKU '${requestedSku}' already exists`);
      }
    }

    // Storefront sync — every product needs a public slug for /product/[slug] URLs.
    // A generated slug is re-rolled below if another till inserts the same name
    // between our check and the insert; a caller-supplied slug is never replaced.
    const slugIsGenerated = !dto.slug?.trim();
    let slug = dto.slug?.trim() || (await this.generateUniqueSlug(name));

    // A blank/omitted SKU is allocated here: readable head from the name plus
    // crypto-random chunks, checked against the catalogue and retried if a
    // concurrent create wins the race. A supplied SKU is never overwritten.
    let product: typeof products.$inferSelect | undefined;
    for (let attempt = 0; attempt < 5 && !product; attempt++) {
      const candidate =
        requestedSku ||
        (attempt < 4 ? await this.generateUniqueSku(name) : fallbackSku(name));
      try {
        [product] = await this.db
          .insert(products)
          .values({ ...dto, name, sku: candidate, slug })
          .returning();
      } catch (error) {
        const constraint = this.uniqueViolationConstraint(error);
        if (constraint === null) throw error;
        if (/sku/i.test(constraint)) {
          if (requestedSku) {
            throw new ConflictException(`SKU '${requestedSku}' already exists`);
          }
          // Generated SKU lost a race — the loop rolls a fresh one.
        } else if (/slug/i.test(constraint) && slugIsGenerated) {
          slug = await this.generateUniqueSlug(name);
        } else {
          throw error;
        }
      }
    }
    if (!product) {
      throw new ConflictException('Could not allocate a unique SKU — please try again');
    }
    await this.recordProductAudit('PRODUCT_CREATED', product.id, staffId, storeId, { name: product.name, sku: product.sku });

    // Auto-create a stock item row so the product appears in inventory immediately
    if (storeId && product) {
      await this.db.insert(stockItems).values({
        productId: product.id,
        storeId,
        quantityOnHand: 0,
        quantityReserved: 0,
        quantityOnOrder: 0,
        reorderPointOverride: null,
        reorderQtyOverride: null,
        sellingPriceOverride: null,
      }).onConflictDoNothing();
    }

    return product;
  }

  async updateProduct(id: string, dto: UpdateProductDto, staffId?: string, storeId?: string) {
    // Storefront sync — backfill a slug for legacy products when they get edited
    const { sku: incomingSku, ...rest } = dto;
    const setValues: Omit<UpdateProductDto, 'sku'> & { sku?: string } = { ...rest };
    if (dto.name) {
      setValues.name = titleCase(dto.name);
    }
    if (incomingSku !== undefined) {
      const sku = normaliseSku(incomingSku);
      if (sku) {
        const duplicate = await this.db
          .select({ id: products.id })
          .from(products)
          .where(
            and(
              sql`upper(btrim(${products.sku})) = ${sku}`,
              ne(products.id, id),
            ),
          )
          .limit(1);
        if (duplicate.length > 0) {
          throw new ConflictException(`SKU '${sku}' already exists`);
        }
        setValues.sku = sku;
      }
      // A blank SKU never erases the code a product already carries.
    }
    if (setValues.name && !dto.slug) {
      const [current] = await this.db
        .select({ slug: products.slug })
        .from(products)
        .where(eq(products.id, id))
        .limit(1);
      if (current && !current.slug) {
        setValues.slug = await this.generateUniqueSlug(setValues.name!, id);
      }
    }

    // The mobile app updates only `imageUrl`; the storefront prefers the
    // gallery `images` array. Promote a changed primary photo to the front
    // (exactly like the storefront admin does) without touching the order on
    // an unrelated edit that simply echoes the current imageUrl back.
    if (
      typeof setValues.imageUrl === 'string' &&
      setValues.imageUrl.length > 0 &&
      dto.images === undefined
    ) {
      const [currentImages] = await this.db
        .select({ imageUrl: products.imageUrl, images: products.images })
        .from(products)
        .where(eq(products.id, id))
        .limit(1);
      if (currentImages && currentImages.imageUrl !== setValues.imageUrl) {
        const previous = Array.isArray(currentImages.images) ? currentImages.images : [];
        setValues.images = [
          setValues.imageUrl,
          ...previous.filter((image) => image !== setValues.imageUrl),
        ];
      }
    }

    let product: typeof products.$inferSelect | undefined;
    try {
      [product] = await this.db
        .update(products)
        .set({ ...setValues, updatedAt: new Date() })
        .where(eq(products.id, id))
        .returning();
    } catch (error) {
      if (this.isSkuUniqueViolation(error)) {
        throw new ConflictException(`SKU '${setValues.sku}' already exists`);
      }
      throw error;
    }

    if (!product) throw new NotFoundException('Product not found');
    await this.recordProductAudit('PRODUCT_UPDATED', product.id, staffId, storeId, { name: product.name, sku: product.sku, changed: Object.keys(dto) });
    return product;
  }

  async deleteProduct(id: string, staffId?: string, storeId?: string) {
    const existing = await this.db.select({ id: products.id, name: products.name, sku: products.sku }).from(products).where(eq(products.id, id)).limit(1);
    if (!existing.length) {
      throw new NotFoundException('Product not found');
    }
    await this.recordProductAudit('PRODUCT_DELETED', id, staffId, storeId, { name: existing[0].name, sku: existing[0].sku });

    // Clean up dependent stock records first to satisfy foreign key constraints
    await this.db.delete(stockAlerts).where(eq(stockAlerts.productId, id));
    await this.db.delete(stockMovements).where(eq(stockMovements.productId, id));
    await this.db.delete(stockBatches).where(eq(stockBatches.productId, id));
    await this.db.delete(stockItems).where(eq(stockItems.productId, id));

    const [deleted] = await this.db.delete(products).where(eq(products.id, id)).returning();
    return { success: true, message: `Product '${deleted?.name ?? id}' deleted successfully` };
  }

  // ── Stock Items (per-store) ────────────────────────────────────────────────
  async getStockItem(productId: string, storeId: string) {
    const [item] = await this.db
      .select()
      .from(stockItems)
      .where(and(eq(stockItems.productId, productId), eq(stockItems.storeId, storeId)))
      .limit(1);
    return item ?? null;
  }

  async upsertStockItem(productId: string, storeId: string, quantityDelta: number) {
    const existing = await this.getStockItem(productId, storeId);

    if (existing) {
      const [updated] = await this.db
        .update(stockItems)
        .set({
          quantityOnHand: sql`${stockItems.quantityOnHand} + ${quantityDelta}`,
          lastMovementAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(stockItems.productId, productId), eq(stockItems.storeId, storeId)))
        .returning();
      return updated;
    }

    const [created] = await this.db
      .insert(stockItems)
      .values({
        productId,
        storeId,
        quantityOnHand: Math.max(0, quantityDelta),
        lastMovementAt: new Date(),
      })
      .returning();
    return created;
  }

  // ── Stock Batches ─────────────────────────────────────────────────────────
  async getBatches(productId: string, storeId: string) {
    return this.db
      .select()
      .from(stockBatches)
      .where(
        and(
          eq(stockBatches.productId, productId),
          eq(stockBatches.storeId, storeId),
          eq(stockBatches.isActive, true),
        ),
      )
      .orderBy(asc(stockBatches.expiryDate));
  }

  async getExpiringBatches(storeId: string, withinDays = 90) {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() + withinDays);
    const cutoffStr = cutoff.toISOString().split('T')[0];

    return this.db
      .select({ batch: stockBatches, product: products })
      .from(stockBatches)
      .innerJoin(products, eq(products.id, stockBatches.productId))
      .where(
        and(
          eq(stockBatches.storeId, storeId),
          eq(stockBatches.isActive, true),
          lte(stockBatches.expiryDate, cutoffStr),
          gte(stockBatches.quantityRemaining, 1),
        ),
      )
      .orderBy(asc(stockBatches.expiryDate))
      .limit(500);
  }

  async createBatch(dto: CreateBatchDto, staffId: string) {
    const [batch] = await this.db.insert(stockBatches).values({
      ...dto,
      quantityRemaining: dto.quantityReceived,
    }).returning();

    // Record stock movement
    const before = await this.getStockItem(dto.productId, dto.storeId);
    const qtyBefore = before?.quantityOnHand ?? 0;

    await this.db.insert(stockMovements).values({
      productId: dto.productId,
      storeId: dto.storeId,
      batchId: batch.id,
      type: 'purchase_in',
      quantityChange: dto.quantityReceived,
      quantityBefore: qtyBefore,
      quantityAfter: qtyBefore + dto.quantityReceived,
      costPricePesewas: dto.costPricePesewas,
      referenceType: 'batch',
      referenceId: batch.id,
      performedById: staffId,
    });

    await this.upsertStockItem(dto.productId, dto.storeId, dto.quantityReceived);
    await this.stockAlerts.evaluateProduct(dto.productId, dto.storeId);
    await this.stockAlerts.evaluateBatch(batch.id);

    return batch;
  }

  // ── Stock Adjustments ─────────────────────────────────────────────────────
  async adjust(dto: StockAdjustmentDto, staffId: string) {
    const isIn = dto.type === 'adjustment_in' || dto.type === 'opening_stock';
    const delta = isIn ? dto.quantity : -dto.quantity;

    const before = await this.getStockItem(dto.productId, dto.storeId);
    const qtyBefore = before?.quantityOnHand ?? 0;
    const qtyAfter = Math.max(0, qtyBefore + delta);

    await this.db.insert(stockMovements).values({
      productId: dto.productId,
      storeId: dto.storeId,
      batchId: dto.batchId,
      type: dto.type,
      quantityChange: delta,
      quantityBefore: qtyBefore,
      quantityAfter: qtyAfter,
      costPricePesewas: dto.costPricePesewas,
      referenceType: 'adjustment',
      performedById: staffId,
      notes: dto.notes,
    });

    const item = await this.upsertStockItem(dto.productId, dto.storeId, delta);
    await this.stockAlerts.evaluateProduct(dto.productId, dto.storeId);

    return item;
  }

  // ── Product activity feed: all stock movements, searchable + paginated ────
  async getActivities(
    storeId: string,
    opts: { search?: string; from?: string; to?: string; page?: number; limit?: number },
  ) {
    const page = Math.max(1, opts.page ?? 1);
    const limit = Math.min(100, Math.max(1, opts.limit ?? 25));
    const conditions = [eq(stockMovements.storeId, storeId)];
    if (opts.search) {
      conditions.push(
        or(ilike(products.name, `%${opts.search}%`), ilike(products.sku, `%${opts.search}%`))!,
      );
    }
    if (opts.from) conditions.push(gte(stockMovements.createdAt, new Date(opts.from)));
    if (opts.to) conditions.push(lte(stockMovements.createdAt, new Date(`${opts.to}T23:59:59.999Z`)));
    const where = and(...conditions);

    const [{ total }] = await this.db
      .select({ total: sql<number>`count(*)::int` })
      .from(stockMovements)
      .innerJoin(products, eq(stockMovements.productId, products.id))
      .where(where);

    const data = await this.db
      .select({
        id: stockMovements.id,
        type: stockMovements.type,
        quantityChange: stockMovements.quantityChange,
        quantityBefore: stockMovements.quantityBefore,
        quantityAfter: stockMovements.quantityAfter,
        referenceType: stockMovements.referenceType,
        referenceId: stockMovements.referenceId,
        notes: stockMovements.notes,
        createdAt: stockMovements.createdAt,
        productId: products.id,
        productName: products.name,
        productSku: products.sku,
        performedById: stockMovements.performedById,
        staffName: sql<string | null>`nullif(trim(concat_ws(' ', ${staffProfile.firstName}, ${staffProfile.lastName})), '')`,
      })
      .from(stockMovements)
      .innerJoin(products, eq(stockMovements.productId, products.id))
      .leftJoin(staffProfile, eq(stockMovements.performedById, staffProfile.id))
      .where(where)
      .orderBy(desc(stockMovements.createdAt))
      .limit(limit)
      .offset((page - 1) * limit);

    return { data, total, page, limit };
  }

  // ── Audit helper: product lifecycle events (never block ops) ──────────────
  private async recordProductAudit(
    action: string,
    productId: string,
    staffId: string | undefined,
    storeId: string | undefined,
    data: Record<string, unknown>,
  ) {
    try {
      await this.db.insert(auditLogs).values({
        staffId: staffId ?? null,
        storeId: storeId ?? null,
        action,
        entityType: 'product',
        entityId: productId,
        newData: data,
      });
    } catch (err) {
      console.warn(`Failed to record product audit ${action}`, err);
    }
  }

  // ── Stock Movements (audit trail) ─────────────────────────────────────────
  async getMovements(
    productId: string,
    storeId: string,
    opts: { from?: string; to?: string; page?: number; limit?: number } = {},
  ) {
    const page = Math.max(1, opts.page ?? 1);
    const limit = Math.min(Math.max(1, opts.limit ?? 20), 100);

    const conditions: any[] = [
      eq(stockMovements.productId, productId),
      eq(stockMovements.storeId, storeId),
    ];
    if (opts.from) {
      const d = new Date(opts.from);
      if (!isNaN(d.getTime())) { d.setHours(0, 0, 0, 0); conditions.push(gte(stockMovements.createdAt, d)); }
    }
    if (opts.to) {
      const d = new Date(opts.to);
      if (!isNaN(d.getTime())) { d.setHours(23, 59, 59, 999); conditions.push(lte(stockMovements.createdAt, d)); }
    }

    const [rows, countResult] = await Promise.all([
      this.db
        .select({
          id: stockMovements.id,
          type: stockMovements.type,
          quantityChange: stockMovements.quantityChange,
          quantityBefore: stockMovements.quantityBefore,
          quantityAfter: stockMovements.quantityAfter,
          referenceType: stockMovements.referenceType,
          referenceId: stockMovements.referenceId,
          notes: stockMovements.notes,
          performedById: stockMovements.performedById,
          staffName: sql<string | null>`nullif(trim(concat_ws(' ', ${staffProfile.firstName}, ${staffProfile.lastName})), '')`,
          createdAt: stockMovements.createdAt,
        })
        .from(stockMovements)
        .leftJoin(staffProfile, eq(stockMovements.performedById, staffProfile.id))
        .where(and(...conditions))
        .orderBy(desc(stockMovements.createdAt))
        .limit(limit)
        .offset((page - 1) * limit),
      this.db
        .select({ count: sql<number>`count(*)` })
        .from(stockMovements)
        .where(and(...conditions)),
    ]);

    return {
      data: rows,
      total: Number(countResult[0]?.count ?? 0),
      page,
      limit,
    };
  }

  // ── Daily stock report: per-product opening / in / out / sold / closing ────
  async getDailyStockReport(storeId: string, from?: string, to?: string) {
    const toDate = to ?? new Date().toISOString().slice(0, 10);
    const fromDate =
      from ??
      new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10);

    const result: any = await this.db.execute(sql`
      with mv as (
        select product_id,
          created_at::date as d,
          sum(case when quantity_change > 0 then quantity_change else 0 end)::int as qty_in,
          sum(case when quantity_change < 0 then -quantity_change else 0 end)::int as qty_out,
          sum(quantity_change)::int as net,
          count(*)::int as moves
        from stock_movement
        where store_id = ${storeId}::uuid
          and created_at >= ${fromDate}::date
          and created_at < (${toDate}::date + interval '1 day')
        group by product_id, created_at::date
      ),
      sold as (
        select si.product_id, s.created_at::date as d, sum(si.quantity)::int as units
        from sale_item si
        join sale s on s.id = si.sale_id
        where s.store_id = ${storeId}::uuid and s.status = 'completed'
          and s.created_at >= ${fromDate}::date
          and s.created_at < (${toDate}::date + interval '1 day')
        group by si.product_id, s.created_at::date
      ),
      opening as (
        select distinct on (m.product_id) m.product_id, m.quantity_after as qty
        from stock_movement m
        where m.store_id = ${storeId}::uuid and m.created_at < ${fromDate}::date
        order by m.product_id, m.created_at desc
      ),
      firstmv as (
        select distinct on (product_id) product_id, quantity_before as qty
        from stock_movement
        where store_id = ${storeId}::uuid
        order by product_id, created_at asc
      ),
      activity as (
        select coalesce(mv.product_id, sold.product_id) as product_id,
          coalesce(mv.d, sold.d) as d,
          coalesce(mv.qty_in, 0)::int as qty_in,
          coalesce(mv.qty_out, 0)::int as qty_out,
          coalesce(mv.net, 0)::int as net,
          coalesce(sold.units, 0)::int as units_sold
        from mv
        full outer join sold
          on sold.product_id = mv.product_id and sold.d = mv.d
      ),
      enriched as (
        select a.d, a.product_id, a.qty_in, a.qty_out, a.net, a.units_sold,
          coalesce(o.qty, f.qty, st.quantity_on_hand, 0)::int as opening
        from activity a
        join product p on p.id = a.product_id
        left join opening o on o.product_id = a.product_id
        left join firstmv f on f.product_id = a.product_id and o.product_id is null
        left join stock_item st on st.product_id = a.product_id and st.store_id = ${storeId}::uuid
      ),
      running as (
        select d, product_id, qty_in, qty_out, net, units_sold, opening,
          opening + sum(net) over (partition by product_id order by d)::int as closing
        from enriched
      )
      select r.d::text as date, p.sku, p.name, r.product_id,
        r.opening, r.qty_in, r.qty_out, r.units_sold, r.net, r.closing
      from running r
      join product p on p.id = r.product_id
      order by r.d, p.name
    `);
    return Array.isArray(result) ? result : result.rows;
  }

  // ── Alerts ────────────────────────────────────────────────────────────────
  async getAlerts(storeId: string) {
    return this.db
      .select({ alert: stockAlerts, product: products })
      .from(stockAlerts)
      .innerJoin(products, eq(products.id, stockAlerts.productId))
      .where(and(eq(stockAlerts.storeId, storeId), eq(stockAlerts.isDismissed, false)))
      .orderBy(desc(stockAlerts.createdAt))
      .limit(200);
  }

  async dismissAlert(alertId: string, staffId: string) {
    const [alert] = await this.db
      .update(stockAlerts)
      .set({ isDismissed: true, dismissedById: staffId, dismissedAt: new Date() })
      .where(eq(stockAlerts.id, alertId))
      .returning();
    return alert;
  }

}
