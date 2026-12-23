import { Injectable, Inject } from '@nestjs/common';
import { eq, and, gte, lte, sql, inArray } from 'drizzle-orm';
import { DRIZZLE, DrizzleDB } from '../../database/database.module';
import {
  sales,
  saleItems,
  products,
  staffProfile,
  categories,
  storefrontOrders,
  storefrontOrderItems,
  paymentIntents,
} from '../../database/schema';
import { normalizeDateRange } from '../../common/utils/date-range';

const num = (value: unknown): number => {
  const n = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};

// ─── Tender classification ──────────────────────────────────────────────────

export interface TenderBucket {
  type: string;
  revenue: number;
  count: number;
}

export interface TenderSaleInput {
  tenderType?: string | null;
  tenderBreakdown?: unknown;
  totalPesewas?: number | string | null;
  /** Card network reported by the gateway when this sale was paid online. */
  cardScheme?: string | null;
}

export interface TenderStorefrontInput {
  paymentMethod?: string | null;
  totalPesewas?: number | string | null;
  cardScheme?: string | null;
}

/** Gateway card network → the tender key used in reports (visa / mastercard). */
export function cardBrandKey(raw?: string | null): 'visa' | 'mastercard' | null {
  const s = (raw ?? '').trim().toUpperCase().replace(/[\s_-]+/g, '');
  if (!s) return null;
  if (s.startsWith('VISA')) return 'visa';
  if (s === 'MASTERCARD' || s === 'MC' || s === 'EUROCARD' || s === 'EUROCARDMASTERCARD') {
    return 'mastercard';
  }
  return null;
}

function saleTenderKey(type: string | null | undefined, cardScheme?: string | null): string {
  const t = (type ?? '').trim().toLowerCase();
  if (t === 'cash') return 'cash';
  if (t === 'momo' || t === 'mobile_money' || t === 'mobile-money') return 'momo';
  if (t === 'card') return cardBrandKey(cardScheme) ?? 'card';
  if (t === 'store_credit' || t === 'storecredit') return 'store_credit';
  if (t === 'split') return 'split';
  if (!t) return 'other';
  return cardBrandKey(t) ?? t;
}

function storefrontTenderKey(
  method: string | null | undefined,
  cardScheme?: string | null,
): string {
  const m = (method ?? '').trim().toLowerCase();
  if (!m) return 'other';
  if (m === 'cash') return 'cash';
  if (m === 'card') return cardBrandKey(cardScheme) ?? 'card';
  const brand = cardBrandKey(m);
  if (brand) return brand;
  if (
    m === 'momo' ||
    m === 'mobile_money' ||
    m === 'mobile-money' ||
    m === 'mtn' ||
    m === 'telecel' ||
    m === 'at' ||
    m === 'airteltigo'
  ) {
    return 'momo';
  }
  if (m === 'store_credit' || m === 'storecredit') return 'store_credit';
  if (m === 'split') return 'split';
  return 'other';
}

function breakdownParts(raw: unknown): Array<{ type: string; amount: number }> {
  if (!Array.isArray(raw)) return [];
  const parts: Array<{ type: string; amount: number }> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const type = (entry as { type?: unknown }).type;
    const amount = num((entry as { amountPesewas?: unknown }).amountPesewas);
    if (typeof type === 'string' && type.trim() && amount > 0) {
      parts.push({ type, amount });
    }
  }
  return parts;
}

/**
 * Collapse POS sales and paid storefront orders into one tender mix.
 *
 * - A split sale contributes each real component from `tender_breakdown`
 *   (cash / momo / card) instead of an opaque "split" bucket; a split with no
 *   usable breakdown falls back to "split".
 * - A card collection whose gateway-reported network is known becomes `visa`
 *   or `mastercard`; otherwise it stays `card` (manual/terminal slips).
 * - Paid storefront orders count as customer payments in the same window and
 *   store scope, so online card/MoMo money shows up beside till takings.
 */
export function buildTenderMix(
  saleRows: TenderSaleInput[],
  storefrontRows: TenderStorefrontInput[] = [],
): TenderBucket[] {
  const buckets = new Map<string, TenderBucket>();
  const add = (type: string, revenue: number, count = 1) => {
    if (!(revenue > 0)) return;
    const existing = buckets.get(type);
    if (existing) {
      existing.revenue += revenue;
      existing.count += count;
    } else {
      buckets.set(type, { type, revenue, count });
    }
  };

  for (const row of saleRows) {
    const parts = breakdownParts(row.tenderBreakdown);
    if (parts.length > 0) {
      for (const part of parts) add(saleTenderKey(part.type, row.cardScheme), part.amount);
      continue;
    }
    add(saleTenderKey(row.tenderType, row.cardScheme), num(row.totalPesewas));
  }
  for (const row of storefrontRows) {
    add(storefrontTenderKey(row.paymentMethod, row.cardScheme), num(row.totalPesewas));
  }

  return [...buckets.values()].sort(
    (a, b) => b.revenue - a.revenue || b.count - a.count || a.type.localeCompare(b.type),
  );
}

@Injectable()
export class ReportingService {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  /** Paid storefront orders in the period — money received online. */
  private storefrontScope(
    storeId: string | null | undefined,
    startDate: Date,
    endDate: Date,
  ): any[] {
    const conditions: any[] = [
      eq(storefrontOrders.paymentStatus, 'paid'),
      gte(storefrontOrders.createdAt, startDate),
      lte(storefrontOrders.createdAt, endDate),
    ];
    if (storeId && storeId !== 'all') {
      conditions.push(eq(storefrontOrders.storeId, storeId));
    }
    return conditions;
  }

  async getSalesSummary(storeId: string | null | undefined, from: string, to: string) {
    const { startDate, endDate } = normalizeDateRange(from, to);

    const conditions: any[] = [
      inArray(sales.status, ['completed', 'partially_refunded']),
      gte(sales.createdAt, startDate),
      lte(sales.createdAt, endDate),
    ];
    if (storeId && storeId !== 'all') {
      conditions.push(eq(sales.storeId, storeId));
    }

    const [[summary], [storefront]] = await Promise.all([
      this.db
        .select({
          totalRevenuePesewas: sql<number>`coalesce(sum(${sales.totalPesewas}), 0)`,
          totalSales: sql<number>`count(*)`,
          totalDiscountsPesewas: sql<number>`coalesce(sum(${sales.discountAmountPesewas}), 0)`,
        })
        .from(sales)
        .where(and(...conditions)),
      this.db
        .select({
          totalRevenuePesewas: sql<number>`coalesce(sum(${storefrontOrders.totalPesewas}), 0)`,
          totalSales: sql<number>`count(*)`,
        })
        .from(storefrontOrders)
        .where(and(...this.storefrontScope(storeId, startDate, endDate))),
    ]);

    const totalRevenuePesewas =
      num(summary?.totalRevenuePesewas) + num(storefront?.totalRevenuePesewas);
    const totalSales = num(summary?.totalSales) + num(storefront?.totalSales);
    return {
      totalRevenuePesewas,
      totalSales,
      avgOrderValuePesewas: totalSales > 0 ? totalRevenuePesewas / totalSales : 0,
      totalDiscountsPesewas: num(summary?.totalDiscountsPesewas),
    };
  }

  async getSalesByDay(storeId: string | null | undefined, from: string, to: string) {
    const { startDate, endDate } = normalizeDateRange(from, to);
    const conditions: any[] = [
      inArray(sales.status, ['completed', 'partially_refunded']),
      gte(sales.createdAt, startDate),
      lte(sales.createdAt, endDate),
    ];
    if (storeId && storeId !== 'all') {
      conditions.push(eq(sales.storeId, storeId));
    }

    const [posRows, webRows] = await Promise.all([
      this.db
        .select({
          date: sql<string>`date(${sales.createdAt})`,
          revenue: sql<number>`coalesce(sum(${sales.totalPesewas}), 0)`,
          count: sql<number>`count(*)`,
        })
        .from(sales)
        .where(and(...conditions))
        .groupBy(sql`date(${sales.createdAt})`),
      this.db
        .select({
          date: sql<string>`date(${storefrontOrders.createdAt})`,
          revenue: sql<number>`coalesce(sum(${storefrontOrders.totalPesewas}), 0)`,
          count: sql<number>`count(*)`,
        })
        .from(storefrontOrders)
        .where(and(...this.storefrontScope(storeId, startDate, endDate)))
        .groupBy(sql`date(${storefrontOrders.createdAt})`),
    ]);

    const byDate = new Map<string, { revenue: number; count: number }>();
    for (const row of [...posRows, ...webRows]) {
      const date = String(row.date);
      const cell = byDate.get(date) ?? { revenue: 0, count: 0 };
      cell.revenue += num(row.revenue);
      cell.count += num(row.count);
      byDate.set(date, cell);
    }
    return [...byDate.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, cell]) => ({
        date,
        revenue: cell.revenue,
        count: cell.count,
        avgOrder: cell.count > 0 ? cell.revenue / cell.count : 0,
      }));
  }

  async getTopProducts(storeId: string | null | undefined, from: string, to: string, limit = 10) {
    const { startDate, endDate } = normalizeDateRange(from, to);
    const conditions: any[] = [
      inArray(sales.status, ['completed', 'partially_refunded']),
      gte(sales.createdAt, startDate),
      lte(sales.createdAt, endDate),
    ];
    if (storeId && storeId !== 'all') {
      conditions.push(eq(sales.storeId, storeId));
    }

    const [posRows, webRows] = await Promise.all([
      this.db
        .select({
          productId: saleItems.productId,
          productName: saleItems.productNameSnapshot,
          productSku: saleItems.productSkuSnapshot,
          totalQtySold: sql<number>`sum(${saleItems.quantity})`,
          totalRevenuePesewas: sql<number>`sum(${saleItems.lineTotalPesewas})`,
        })
        .from(saleItems)
        .innerJoin(sales, eq(sales.id, saleItems.saleId))
        .where(and(...conditions))
        .groupBy(saleItems.productId, saleItems.productNameSnapshot, saleItems.productSkuSnapshot),
      this.db
        .select({
          productId: storefrontOrderItems.productId,
          productName: storefrontOrderItems.name,
          productSku: products.sku,
          totalQtySold: sql<number>`coalesce(sum(${storefrontOrderItems.quantity}), 0)`,
          totalRevenuePesewas: sql<number>`coalesce(sum(${storefrontOrderItems.pricePesewas} * ${storefrontOrderItems.quantity}), 0)`,
        })
        .from(storefrontOrderItems)
        .innerJoin(storefrontOrders, eq(storefrontOrders.id, storefrontOrderItems.orderId))
        .leftJoin(products, eq(products.id, storefrontOrderItems.productId))
        .where(and(...this.storefrontScope(storeId, startDate, endDate)))
        .groupBy(storefrontOrderItems.productId, storefrontOrderItems.name, products.sku),
    ]);

    const merged = new Map<
      string,
      {
        productId: string;
        productName: string;
        productSku: string;
        totalQtySold: number;
        totalRevenuePesewas: number;
      }
    >();
    for (const row of [...posRows, ...webRows]) {
      const name = row.productName ?? '';
      const key = row.productId ?? `name:${name.trim().toLowerCase()}`;
      const existing = merged.get(key);
      if (existing) {
        existing.totalQtySold += num(row.totalQtySold);
        existing.totalRevenuePesewas += num(row.totalRevenuePesewas);
        if (!existing.productSku && row.productSku) existing.productSku = row.productSku;
      } else {
        merged.set(key, {
          productId: row.productId ?? '',
          productName: name,
          productSku: row.productSku ?? '',
          totalQtySold: num(row.totalQtySold),
          totalRevenuePesewas: num(row.totalRevenuePesewas),
        });
      }
    }
    return [...merged.values()]
      .sort((a, b) => b.totalRevenuePesewas - a.totalRevenuePesewas)
      .slice(0, limit);
  }

  async getPerCashierPerformance(storeId: string | null | undefined, from: string, to: string) {
    const { startDate, endDate } = normalizeDateRange(from, to);
    const conditions: any[] = [
      inArray(sales.status, ['completed', 'partially_refunded']),
      gte(sales.createdAt, startDate),
      lte(sales.createdAt, endDate),
    ];
    if (storeId && storeId !== 'all') {
      conditions.push(eq(sales.storeId, storeId));
    }

    const [posRows, webRows] = await Promise.all([
      this.db
        .select({
          cashierId: sales.cashierId,
          firstName: staffProfile.firstName,
          lastName: staffProfile.lastName,
          totalRevenuePesewas: sql<number>`coalesce(sum(${sales.totalPesewas}), 0)`,
          saleCount: sql<number>`count(*)`,
        })
        .from(sales)
        .innerJoin(staffProfile, eq(staffProfile.id, sales.cashierId))
        .where(and(...conditions))
        .groupBy(sales.cashierId, staffProfile.firstName, staffProfile.lastName),
      this.db
        .select({
          cashierId: storefrontOrders.createdByStaffId,
          firstName: staffProfile.firstName,
          lastName: staffProfile.lastName,
          totalRevenuePesewas: sql<number>`coalesce(sum(${storefrontOrders.totalPesewas}), 0)`,
          saleCount: sql<number>`count(*)`,
        })
        .from(storefrontOrders)
        .innerJoin(staffProfile, eq(staffProfile.id, storefrontOrders.createdByStaffId))
        .where(and(...this.storefrontScope(storeId, startDate, endDate)))
        .groupBy(
          storefrontOrders.createdByStaffId,
          staffProfile.firstName,
          staffProfile.lastName,
        ),
    ]);

    const merged = new Map<
      string,
      {
        cashierId: string;
        firstName: string;
        lastName: string;
        totalRevenuePesewas: number;
        saleCount: number;
      }
    >();
    for (const row of [...posRows, ...webRows]) {
      if (!row.cashierId) continue;
      const existing = merged.get(row.cashierId);
      if (existing) {
        existing.totalRevenuePesewas += num(row.totalRevenuePesewas);
        existing.saleCount += num(row.saleCount);
      } else {
        merged.set(row.cashierId, {
          cashierId: row.cashierId,
          firstName: row.firstName,
          lastName: row.lastName,
          totalRevenuePesewas: num(row.totalRevenuePesewas),
          saleCount: num(row.saleCount),
        });
      }
    }
    return [...merged.values()]
      .map((row) => ({
        ...row,
        avgOrderValuePesewas: row.saleCount > 0 ? row.totalRevenuePesewas / row.saleCount : 0,
      }))
      .sort((a, b) => b.totalRevenuePesewas - a.totalRevenuePesewas);
  }

  async getPerCategoryPerformance(storeId: string | null | undefined, from: string, to: string) {
    const { startDate, endDate } = normalizeDateRange(from, to);
    const conditions: any[] = [
      inArray(sales.status, ['completed', 'partially_refunded']),
      gte(sales.createdAt, startDate),
      lte(sales.createdAt, endDate),
    ];
    if (storeId && storeId !== 'all') {
      conditions.push(eq(sales.storeId, storeId));
    }

    const [posRows, webRows] = await Promise.all([
      this.db
        .select({
          categoryId: products.categoryId,
          categoryName: categories.name,
          totalRevenuePesewas: sql<number>`coalesce(sum(${saleItems.lineTotalPesewas}), 0)`,
          totalQtySold: sql<number>`sum(${saleItems.quantity})`,
        })
        .from(saleItems)
        .innerJoin(sales, eq(sales.id, saleItems.saleId))
        .innerJoin(products, eq(products.id, saleItems.productId))
        .leftJoin(categories, eq(categories.id, products.categoryId))
        .where(and(...conditions))
        .groupBy(products.categoryId, categories.name),
      this.db
        .select({
          categoryId: products.categoryId,
          categoryName: categories.name,
          totalRevenuePesewas: sql<number>`coalesce(sum(${storefrontOrderItems.pricePesewas} * ${storefrontOrderItems.quantity}), 0)`,
          totalQtySold: sql<number>`coalesce(sum(${storefrontOrderItems.quantity}), 0)`,
        })
        .from(storefrontOrderItems)
        .innerJoin(storefrontOrders, eq(storefrontOrders.id, storefrontOrderItems.orderId))
        .leftJoin(products, eq(products.id, storefrontOrderItems.productId))
        .leftJoin(categories, eq(categories.id, products.categoryId))
        .where(and(...this.storefrontScope(storeId, startDate, endDate)))
        .groupBy(products.categoryId, categories.name),
    ]);

    const merged = new Map<
      string,
      {
        categoryId: string | null;
        categoryName: string | null;
        totalRevenuePesewas: number;
        totalQtySold: number;
      }
    >();
    for (const row of [...posRows, ...webRows]) {
      const key = row.categoryId ?? 'uncategorised';
      const existing = merged.get(key);
      if (existing) {
        existing.totalRevenuePesewas += num(row.totalRevenuePesewas);
        existing.totalQtySold += num(row.totalQtySold);
      } else {
        merged.set(key, {
          categoryId: row.categoryId,
          categoryName: row.categoryName,
          totalRevenuePesewas: num(row.totalRevenuePesewas),
          totalQtySold: num(row.totalQtySold),
        });
      }
    }
    return [...merged.values()].sort(
      (a, b) => b.totalRevenuePesewas - a.totalRevenuePesewas,
    );
  }

  async getSalesByTender(storeId: string | null | undefined, from: string, to: string) {
    const { startDate, endDate } = normalizeDateRange(from, to);
    const conditions: any[] = [
      inArray(sales.status, ['completed', 'partially_refunded']),
      gte(sales.createdAt, startDate),
      lte(sales.createdAt, endDate),
    ];
    if (storeId && storeId !== 'all') {
      conditions.push(eq(sales.storeId, storeId));
    }

    const [posRows, webRows] = await Promise.all([
      this.db
        .select({
          id: sales.id,
          tenderType: sales.tenderType,
          tenderBreakdown: sales.tenderBreakdown,
          totalPesewas: sales.totalPesewas,
          cardScheme: paymentIntents.cardScheme,
        })
        .from(sales)
        .leftJoin(
          paymentIntents,
          and(eq(paymentIntents.saleId, sales.id), eq(paymentIntents.status, 'captured')),
        )
        .where(and(...conditions)),
      this.db
        .select({
          id: storefrontOrders.id,
          paymentMethod: storefrontOrders.paymentMethod,
          totalPesewas: storefrontOrders.totalPesewas,
          cardScheme: paymentIntents.cardScheme,
        })
        .from(storefrontOrders)
        .leftJoin(
          paymentIntents,
          and(
            eq(paymentIntents.storefrontOrderId, storefrontOrders.id),
            eq(paymentIntents.status, 'captured'),
          ),
        )
        .where(and(...this.storefrontScope(storeId, startDate, endDate))),
    ]);

    const saleById = new Map<string, TenderSaleInput>();
    for (const row of posRows) {
      const existing = saleById.get(row.id);
      if (!existing || (!existing.cardScheme && row.cardScheme)) {
        saleById.set(row.id, {
          tenderType: row.tenderType,
          tenderBreakdown: row.tenderBreakdown,
          totalPesewas: row.totalPesewas,
          cardScheme: row.cardScheme,
        });
      }
    }
    const orderById = new Map<string, TenderStorefrontInput>();
    for (const row of webRows) {
      const existing = orderById.get(row.id);
      if (!existing || (!existing.cardScheme && row.cardScheme)) {
        orderById.set(row.id, {
          paymentMethod: row.paymentMethod,
          totalPesewas: row.totalPesewas,
          cardScheme: row.cardScheme,
        });
      }
    }
    return buildTenderMix([...saleById.values()], [...orderById.values()]);
  }

  async getHourlyHeatmap(storeId: string | null | undefined, from: string, to: string) {
    const { startDate, endDate } = normalizeDateRange(from, to);
    const conditions: any[] = [
      inArray(sales.status, ['completed', 'partially_refunded']),
      gte(sales.createdAt, startDate),
      lte(sales.createdAt, endDate),
    ];
    if (storeId && storeId !== 'all') {
      conditions.push(eq(sales.storeId, storeId));
    }

    const [posRows, webRows] = await Promise.all([
      this.db
        .select({
          hour: sql<number>`extract(hour from ${sales.createdAt})`,
          dayOfWeek: sql<number>`extract(dow from ${sales.createdAt})`,
          count: sql<number>`count(*)`,
          revenue: sql<number>`coalesce(sum(${sales.totalPesewas}), 0)`,
        })
        .from(sales)
        .where(and(...conditions))
        .groupBy(
          sql`extract(hour from ${sales.createdAt})`,
          sql`extract(dow from ${sales.createdAt})`,
        ),
      this.db
        .select({
          hour: sql<number>`extract(hour from ${storefrontOrders.createdAt})`,
          dayOfWeek: sql<number>`extract(dow from ${storefrontOrders.createdAt})`,
          count: sql<number>`count(*)`,
          revenue: sql<number>`coalesce(sum(${storefrontOrders.totalPesewas}), 0)`,
        })
        .from(storefrontOrders)
        .where(and(...this.storefrontScope(storeId, startDate, endDate)))
        .groupBy(
          sql`extract(hour from ${storefrontOrders.createdAt})`,
          sql`extract(dow from ${storefrontOrders.createdAt})`,
        ),
    ]);

    const cells = new Map<
      string,
      { hour: number; dayOfWeek: number; count: number; revenue: number }
    >();
    for (const row of [...posRows, ...webRows]) {
      const hour = Math.trunc(num(row.hour));
      const dayOfWeek = Math.trunc(num(row.dayOfWeek));
      const key = `${hour}:${dayOfWeek}`;
      const cell = cells.get(key) ?? { hour, dayOfWeek, count: 0, revenue: 0 };
      cell.count += num(row.count);
      cell.revenue += num(row.revenue);
      cells.set(key, cell);
    }
    return [...cells.values()];
  }
}
