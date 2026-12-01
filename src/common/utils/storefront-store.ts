import { eq, asc } from 'drizzle-orm';
import type { ConfigService } from '@nestjs/config';
import type { DrizzleDB } from '../../database/database.module';
import { stores } from '../../database/schema';

/**
 * The single physical store the storefront sells from.
 *
 * Both what we ADVERTISE as in stock (the catalogue) and what we RESERVE at
 * checkout (storefront order creation) must resolve through this one function.
 * They used to disagree: the catalogue summed stock across every branch while
 * `createOrder` read one arbitrary store, so a product shown as "2 available"
 * failed with "…is out of stock" the moment the customer pressed Pay.
 *
 * Order of preference:
 *  1. STOREFRONT_STORE_ID — explicit, and the only sane choice while branches
 *     still hold unrelated stock pools.
 *  2. First active store, ordered by code so the fallback is deterministic
 *     (an unordered LIMIT 1 can return a different row between calls).
 */
export async function resolveStorefrontStoreId(
  db: DrizzleDB,
  config: ConfigService,
): Promise<string | null> {
  const configured = config.get<string>('storefront.storeId');
  if (configured) return configured;

  const [store] = await db
    .select({ id: stores.id })
    .from(stores)
    .where(eq(stores.status, 'active'))
    .orderBy(asc(stores.code))
    .limit(1);

  return store?.id ?? null;
}
