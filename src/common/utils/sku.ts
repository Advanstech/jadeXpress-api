import { randomInt, randomUUID } from 'crypto';

/** Matches the `varchar(100)` product.sku column. */
export const SKU_MAX_LENGTH = 100;

const SKU_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * Normalise a staff-entered SKU.
 *
 * Every SKU already in the catalogue is uppercase and trimmed (audited
 * 2026-12-22), so new codes follow the same convention: whitespace runs
 * become `-`, letters are upper-cased, and the result is clipped to the
 * column width. Returns `''` when nothing usable was supplied, which callers
 * treat as "generate one".
 */
export function normaliseSku(raw: string | null | undefined): string {
  return (raw ?? '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toUpperCase()
    .slice(0, SKU_MAX_LENGTH);
}

/**
 * Build a readable, collision-resistant SKU from a product name:
 * `NAME8CH-XXXX-YYYY` (e.g. `E45CREAM-9K2Q-7ZDM`), the same shape the
 * invoice wizards already produced so shelf labels and search keep working.
 *
 * `random` is injectable for tests; production uses crypto randomness.
 */
export function generateSku(
  name: string | null | undefined,
  random: (max: number) => number = randomInt,
): string {
  const base =
    (name ?? '')
      .replace(/[^a-zA-Z0-9]/g, '')
      .toUpperCase()
      .slice(0, 8) || 'ITEM';
  const chunk = () =>
    Array.from(
      { length: 4 },
      () => SKU_ALPHABET[random(SKU_ALPHABET.length) % SKU_ALPHABET.length],
    ).join('');
  return `${base}-${chunk()}-${chunk()}`.slice(0, SKU_MAX_LENGTH);
}

/**
 * Last-resort SKU when random candidates keep colliding. Derived from a UUID
 * so it can never clash with another fallback or with generated codes.
 */
export function fallbackSku(name?: string | null): string {
  const base =
    (name ?? '')
      .replace(/[^a-zA-Z0-9]/g, '')
      .toUpperCase()
      .slice(0, 8) || 'ITEM';
  return `${base}-${randomUUID().replace(/-/g, '').slice(0, 16).toUpperCase()}`.slice(
    0,
    SKU_MAX_LENGTH,
  );
}
