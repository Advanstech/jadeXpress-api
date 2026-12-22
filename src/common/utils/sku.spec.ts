import { describe, expect, it } from 'vitest';
import { fallbackSku, generateSku, normaliseSku, SKU_MAX_LENGTH } from './sku';

describe('normaliseSku', () => {
  it.each([undefined, null, '', '   ', '\t\n'])(
    'treats %j as "no SKU supplied"',
    (raw) => {
      expect(normaliseSku(raw as string | null | undefined)).toBe('');
    },
  );

  it('trims, collapses whitespace and upper-cases staff input', () => {
    expect(normaliseSku('  vit c 1000  ')).toBe('VIT-C-1000');
    expect(normaliseSku('e45-cream-350g')).toBe('E45-CREAM-350G');
    expect(normaliseSku('SKU_ABC.1')).toBe('SKU_ABC.1');
  });

  it('never exceeds the column width', () => {
    const normalised = normaliseSku('A'.repeat(500));
    expect(normalised).toHaveLength(SKU_MAX_LENGTH);
  });
});

describe('generateSku', () => {
  it('uses an 8-character uppercase head and two 4-character chunks', () => {
    const sku = generateSku('La Roche-Posay Lipikar Lait Urea 10% (400ml)', () => 0);
    expect(sku).toBe('LAROCHEP-0000-0000');
    expect(sku).toMatch(/^[A-Z0-9]{1,8}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  });

  it('falls back to ITEM when the name has no letters or digits', () => {
    expect(generateSku('!!!', () => 0)).toBe('ITEM-0000-0000');
    expect(generateSku(null, () => 0)).toBe('ITEM-0000-0000');
  });

  it('produces different codes for different random draws (and stays unique in a burst)', () => {
    const skus = new Set<string>();
    for (let i = 0; i < 500; i++) skus.add(generateSku('Vitamin C 1000mg'));
    expect(skus.size).toBe(500);
  });

  it('never exceeds the column width', () => {
    expect(generateSku('B'.repeat(200), () => 35).length).toBeLessThanOrEqual(SKU_MAX_LENGTH);
  });
});

describe('fallbackSku', () => {
  it('starts with the name head and stays within the column', () => {
    const sku = fallbackSku('Paracetamol 500mg');
    expect(sku.startsWith('PARACETA-')).toBe(true);
    expect(sku.length).toBeLessThanOrEqual(SKU_MAX_LENGTH);
    expect(sku).toMatch(/^[A-Z0-9-]+$/);
  });
});
