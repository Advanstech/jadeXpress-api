import { Test, TestingModule } from '@nestjs/testing';
import { buildTenderMix, cardBrandKey, ReportingService } from './reporting.service';
import { DRIZZLE } from '../../database/database.module';

describe('cardBrandKey', () => {
  it('maps Visa variants', () => {
    expect(cardBrandKey('VISA')).toBe('visa');
    expect(cardBrandKey(' visa debit ')).toBe('visa');
  });

  it('maps Mastercard variants', () => {
    expect(cardBrandKey('MASTERCARD')).toBe('mastercard');
    expect(cardBrandKey('Master Card')).toBe('mastercard');
    expect(cardBrandKey('master-card')).toBe('mastercard');
    expect(cardBrandKey('MC')).toBe('mastercard');
  });

  it('returns null for unknown or missing schemes', () => {
    expect(cardBrandKey(null)).toBeNull();
    expect(cardBrandKey('')).toBeNull();
    expect(cardBrandKey('AMEX')).toBeNull();
  });
});

describe('buildTenderMix', () => {
  it('aggregates plain POS tenders and sorts by revenue', () => {
    const rows = buildTenderMix([
      { tenderType: 'cash', totalPesewas: 60000 },
      { tenderType: 'cash', totalPesewas: 40000 },
      { tenderType: 'momo', totalPesewas: 25000 },
      { tenderType: 'card', totalPesewas: 15000 },
    ]);
    expect(rows).toEqual([
      { type: 'cash', revenue: 100000, count: 2 },
      { type: 'momo', revenue: 25000, count: 1 },
      { type: 'card', revenue: 15000, count: 1 },
    ]);
  });

  it('expands a split sale into its real breakdown components', () => {
    const rows = buildTenderMix([
      {
        tenderType: 'split',
        tenderBreakdown: [
          { type: 'cash', amountPesewas: 19000 },
          { type: 'momo', amountPesewas: 20000 },
        ],
        totalPesewas: 39000,
      },
    ]);
    expect(rows).toEqual([
      { type: 'momo', revenue: 20000, count: 1 },
      { type: 'cash', revenue: 19000, count: 1 },
    ]);
    expect(rows.find((r) => r.type === 'split')).toBeUndefined();
  });

  it('keeps a split bucket when the breakdown is empty or unusable', () => {
    const rows = buildTenderMix([
      { tenderType: 'split', tenderBreakdown: [], totalPesewas: 12000 },
      { tenderType: 'split', totalPesewas: 8000 },
    ]);
    expect(rows).toEqual([{ type: 'split', revenue: 20000, count: 2 }]);
  });

  it('labels gateway cards by network and leaves unknown cards as Card', () => {
    const rows = buildTenderMix([
      { tenderType: 'card', totalPesewas: 43000, cardScheme: 'VISA' },
      { tenderType: 'card', totalPesewas: 10000, cardScheme: 'MASTERCARD' },
      { tenderType: 'card', totalPesewas: 5000, cardScheme: null },
    ]);
    expect(rows).toEqual([
      { type: 'visa', revenue: 43000, count: 1 },
      { type: 'mastercard', revenue: 10000, count: 1 },
      { type: 'card', revenue: 5000, count: 1 },
    ]);
  });

  it('labels the card leg of a split sale from the captured gateway intent', () => {
    const rows = buildTenderMix([
      {
        tenderType: 'split',
        tenderBreakdown: [
          { type: 'cash', amountPesewas: 10000 },
          { type: 'card', amountPesewas: 25000 },
        ],
        totalPesewas: 35000,
        cardScheme: 'MASTERCARD',
      },
    ]);
    expect(rows).toEqual([
      { type: 'mastercard', revenue: 25000, count: 1 },
      { type: 'cash', revenue: 10000, count: 1 },
    ]);
  });

  it('includes paid storefront orders and merges them with POS tenders', () => {
    const rows = buildTenderMix(
      [
        { tenderType: 'cash', totalPesewas: 356500 },
        { tenderType: 'momo', totalPesewas: 20000 },
      ],
      [
        { paymentMethod: 'card', totalPesewas: 21500, cardScheme: 'VISA' },
        { paymentMethod: 'momo', totalPesewas: 5000, cardScheme: null },
      ],
    );
    expect(rows).toEqual([
      { type: 'cash', revenue: 356500, count: 1 },
      { type: 'momo', revenue: 25000, count: 2 },
      { type: 'visa', revenue: 21500, count: 1 },
    ]);
  });

  it('ignores zero-value rows and falls back when breakdown entries are invalid', () => {
    const rows = buildTenderMix([
      { tenderType: 'cash', totalPesewas: 0 },
      {
        tenderType: 'momo',
        tenderBreakdown: [{ type: 'momo', amountPesewas: 0 }],
        totalPesewas: 15000,
      },
    ]);
    expect(rows).toEqual([{ type: 'momo', revenue: 15000, count: 1 }]);
  });

  it('maps legacy/unknown keys to sensible buckets', () => {
    const rows = buildTenderMix(
      [
        { tenderType: 'store_credit', totalPesewas: 10000 },
        { tenderType: null, totalPesewas: 5000 },
      ],
      [{ paymentMethod: 'mobile_money', totalPesewas: 7000 }],
    );
    expect(rows).toEqual([
      { type: 'store_credit', revenue: 10000, count: 1 },
      { type: 'momo', revenue: 7000, count: 1 },
      { type: 'other', revenue: 5000, count: 1 },
    ]);
  });
});

describe('ReportingService', () => {
  let service: ReportingService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [ReportingService, { provide: DRIZZLE, useValue: {} }],
    }).compile();
    service = module.get<ReportingService>(ReportingService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
