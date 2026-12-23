import { Test, TestingModule } from '@nestjs/testing';
import { ExpensesService, collapseCategoryDuplicates } from './expenses.service';
import { DRIZZLE } from '../../database/database.module';

const row = (id: string, name: string, storeId: string | null = null) => ({
  id,
  name,
  storeId,
});

describe('collapseCategoryDuplicates', () => {
  it('keeps one row per name, case-insensitively', () => {
    const out = collapseCategoryDuplicates([
      row('a', 'Regulatory & Fees'),
      row('b', 'Regulatory & Fees'),
      row('c', 'regulatory & fees'),
      row('d', 'Utilities'),
    ]);
    expect(out.map((r) => r.id)).toEqual(['a', 'd']);
  });

  it('prefers the branch row over the org-wide default of the same name', () => {
    const out = collapseCategoryDuplicates(
      [row('org', 'Transport', null), row('branch', 'Transport', 'store-1')],
      'store-1',
    );
    expect(out.map((r) => r.id)).toEqual(['branch']);
  });

  it('keeps the org-wide default when the branch has no same-named row', () => {
    const out = collapseCategoryDuplicates(
      [row('org', 'Transport', null), row('other', 'Transport', 'store-2')],
      'store-1',
    );
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe('org');
  });

  it('returns names sorted and trims nothing from the kept label', () => {
    const out = collapseCategoryDuplicates([
      row('u', 'Utilities'),
      row('i', ' Insurance '),
      row('m', 'Maintenance'),
    ]);
    expect(out.map((r) => r.name)).toEqual([' Insurance ', 'Maintenance', 'Utilities']);
  });

  it('passes a clean list through unchanged', () => {
    const rows = [row('a', 'Rent'), row('b', 'Utilities')];
    expect(collapseCategoryDuplicates(rows)).toEqual(rows);
  });
});

describe('ExpensesService', () => {
  let service: ExpensesService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [ExpensesService, { provide: DRIZZLE, useValue: {} }],
    }).compile();
    service = module.get<ExpensesService>(ExpensesService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
