import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, gt, inArray, isNotNull } from 'drizzle-orm';
import { DRIZZLE, DrizzleDB } from '../../database/database.module';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import {
  products,
  stockAlerts,
  stockBatches,
  stockItems,
  stockMovements,
} from '../../database/schema';

type StockAlertState = 'out_of_stock' | 'low_stock' | null;

/**
 * Single place that decides when a product needs a stock alert.
 *
 * Every path that moves stock (sales, voids, refunds, adjustments, transfers,
 * purchase receipts, storefront orders) calls this after the stock change has
 * committed, so the alert rows, the dashboard counters and the realtime/push
 * notifications always describe the stock that is actually on the shelf.
 *
 * Evaluation is idempotent: an active alert is refreshed in place instead of
 * being duplicated, a recovered product closes its low/out alerts, and a
 * manager-dismissed alert stays quiet until stock genuinely recovers and dips
 * again. Nothing here ever throws — alert bookkeeping must never fail the
 * stock operation that triggered it.
 */
@Injectable()
export class StockAlertsService {
  private readonly logger = new Logger(StockAlertsService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly realtime: RealtimeGateway,
  ) {}

  /** Evaluate many products in one store (e.g. after a sale with several lines). */
  async evaluateProducts(productIds: string[], storeId: string): Promise<void> {
    for (const productId of new Set(productIds.filter(Boolean))) {
      await this.evaluateProduct(productId, storeId);
    }
  }

  /** Evaluate the low/out-of-stock state of one product in one store. */
  async evaluateProduct(productId: string, storeId: string): Promise<void> {
    try {
      const [product] = await this.db
        .select({ id: products.id, name: products.name, reorderPoint: products.reorderPoint })
        .from(products)
        .where(eq(products.id, productId))
        .limit(1);
      if (!product) return;

      const [stockItem] = await this.db
        .select({ quantityOnHand: stockItems.quantityOnHand })
        .from(stockItems)
        .where(and(eq(stockItems.productId, productId), eq(stockItems.storeId, storeId)))
        .limit(1);
      const qty = stockItem?.quantityOnHand ?? 0;
      const reorderPoint = product.reorderPoint ?? 0;
      const desired: StockAlertState =
        qty <= 0 ? 'out_of_stock' : qty <= reorderPoint ? 'low_stock' : null;

      const active = await this.db
        .select()
        .from(stockAlerts)
        .where(
          and(
            eq(stockAlerts.productId, productId),
            eq(stockAlerts.storeId, storeId),
            eq(stockAlerts.isDismissed, false),
            inArray(stockAlerts.type, ['low_stock', 'out_of_stock']),
          ),
        );

      // Stock is healthy again — close whatever alert was still open.
      if (desired === null) {
        if (active.length > 0) {
          await this.db
            .update(stockAlerts)
            .set({ isDismissed: true, dismissedAt: new Date() })
            .where(inArray(stockAlerts.id, active.map((a) => a.id)));
        }
        return;
      }

      // Escalating (low → out) or de-escalating (out → low): retire the old state.
      const other = active.filter((a) => a.type !== desired);
      if (other.length > 0) {
        await this.db
          .update(stockAlerts)
          .set({ isDismissed: true, dismissedAt: new Date() })
          .where(inArray(stockAlerts.id, other.map((a) => a.id)));
      }

      const message =
        desired === 'out_of_stock'
          ? `${product.name} is out of stock`
          : `${product.name} is below reorder point (${qty} remaining)`;

      const same = active.filter((a) => a.type === desired);
      if (same.length > 0) {
        const [keep, ...dupes] = same.sort(
          (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
        );
        if (keep.message !== message || keep.quantityOnHand !== qty) {
          await this.db
            .update(stockAlerts)
            .set({ message, quantityOnHand: qty })
            .where(eq(stockAlerts.id, keep.id));
        }
        // Older builds could stack duplicates; collapse them onto the live row.
        if (dupes.length > 0) {
          await this.db
            .delete(stockAlerts)
            .where(inArray(stockAlerts.id, dupes.map((d) => d.id)));
        }
        return;
      }

      // Nothing active. Honour a manager's dismissal until the shelf recovers
      // past the threshold (a ledger row proves it) and dips again.
      const [dismissed] = await this.db
        .select({ dismissedAt: stockAlerts.dismissedAt })
        .from(stockAlerts)
        .where(
          and(
            eq(stockAlerts.productId, productId),
            eq(stockAlerts.storeId, storeId),
            eq(stockAlerts.type, desired),
            eq(stockAlerts.isDismissed, true),
            isNotNull(stockAlerts.dismissedById),
          ),
        )
        .orderBy(desc(stockAlerts.dismissedAt))
        .limit(1);
      if (dismissed?.dismissedAt) {
        const threshold = desired === 'out_of_stock' ? 0 : reorderPoint;
        const [recovered] = await this.db
          .select({ id: stockMovements.id })
          .from(stockMovements)
          .where(
            and(
              eq(stockMovements.productId, productId),
              eq(stockMovements.storeId, storeId),
              gt(stockMovements.createdAt, dismissed.dismissedAt),
              gt(stockMovements.quantityAfter, threshold),
            ),
          )
          .limit(1);
        if (!recovered) return;
      }

      const [alert] = await this.db
        .insert(stockAlerts)
        .values({
          productId,
          storeId,
          type: desired,
          severity: desired === 'out_of_stock' ? 'critical' : 'warning',
          message,
          quantityOnHand: qty,
        })
        .returning();

      if (alert) {
        this.realtime.broadcastStockAlert(storeId, {
          alertId: alert.id,
          productId,
          type: alert.type,
          severity: alert.severity,
          message,
        });
      }
    } catch (err: any) {
      // A concurrent evaluator may win the unique-index insert — or storage
      // may be briefly unavailable. Either way the stock change already
      // committed; log and move on.
      this.logger.warn(
        `Stock alert check failed for ${productId} @ ${storeId}: ${err?.message ?? err}`,
      );
    }
  }

  /** Expiry alert for a received batch — keeps one live alert per batch+stage. */
  async evaluateBatch(batchId: string): Promise<void> {
    try {
      const [batch] = await this.db
        .select()
        .from(stockBatches)
        .where(eq(stockBatches.id, batchId))
        .limit(1);
      if (!batch?.expiryDate) return;

      const [product] = await this.db
        .select({ name: products.name })
        .from(products)
        .where(eq(products.id, batch.productId))
        .limit(1);
      if (!product) return;

      const daysToExpiry = Math.ceil(
        (new Date(batch.expiryDate).getTime() - Date.now()) / (1000 * 60 * 60 * 24),
      );
      const desired: 'expiry_critical' | 'expiry_soon' | null =
        daysToExpiry <= 30 ? 'expiry_critical' : daysToExpiry <= 90 ? 'expiry_soon' : null;

      const active = await this.db
        .select()
        .from(stockAlerts)
        .where(
          and(
            eq(stockAlerts.batchId, batchId),
            eq(stockAlerts.isDismissed, false),
            inArray(stockAlerts.type, ['expiry_soon', 'expiry_critical']),
          ),
        );

      if (desired === null) {
        if (active.length > 0) {
          await this.db
            .update(stockAlerts)
            .set({ isDismissed: true, dismissedAt: new Date() })
            .where(inArray(stockAlerts.id, active.map((a) => a.id)));
        }
        return;
      }

      const other = active.filter((a) => a.type !== desired);
      if (other.length > 0) {
        await this.db
          .update(stockAlerts)
          .set({ isDismissed: true, dismissedAt: new Date() })
          .where(inArray(stockAlerts.id, other.map((a) => a.id)));
      }

      const message = `Batch ${batch.batchNumber ?? batchId} of ${product.name} expires in ${daysToExpiry} days`;
      const same = active.filter((a) => a.type === desired);
      if (same.length > 0) {
        const [keep, ...dupes] = same.sort(
          (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
        );
        if (
          keep.message !== message ||
          keep.quantityOnHand !== batch.quantityRemaining ||
          keep.expiryDate !== batch.expiryDate
        ) {
          await this.db
            .update(stockAlerts)
            .set({
              message,
              quantityOnHand: batch.quantityRemaining,
              expiryDate: batch.expiryDate,
            })
            .where(eq(stockAlerts.id, keep.id));
        }
        if (dupes.length > 0) {
          await this.db
            .delete(stockAlerts)
            .where(inArray(stockAlerts.id, dupes.map((d) => d.id)));
        }
        return;
      }

      // Once dismissed for this batch+stage, stay quiet — escalation to
      // expiry_critical is a different type and will raise a fresh alert.
      const [dismissed] = await this.db
        .select({ id: stockAlerts.id })
        .from(stockAlerts)
        .where(
          and(
            eq(stockAlerts.batchId, batchId),
            eq(stockAlerts.type, desired),
            eq(stockAlerts.isDismissed, true),
          ),
        )
        .limit(1);
      if (dismissed) return;

      const [alert] = await this.db
        .insert(stockAlerts)
        .values({
          productId: batch.productId,
          storeId: batch.storeId,
          batchId,
          type: desired,
          severity: desired === 'expiry_critical' ? 'critical' : 'warning',
          message,
          quantityOnHand: batch.quantityRemaining,
          expiryDate: batch.expiryDate,
        })
        .returning();

      if (alert) {
        this.realtime.broadcastStockAlert(batch.storeId, {
          alertId: alert.id,
          productId: batch.productId,
          type: alert.type,
          severity: alert.severity,
          message,
        });
      }
    } catch (err: any) {
      this.logger.warn(`Expiry alert check failed for batch ${batchId}: ${err?.message ?? err}`);
    }
  }
}
