import { Injectable, Inject, NotFoundException } from '@nestjs/common';
import { eq, and, gte, lte, desc, sql, or, isNull } from 'drizzle-orm';
import { DRIZZLE, DrizzleDB } from '../../database/database.module';
import { expenses, expenseCategories, ledgerEntries, staffProfile } from '../../database/schema';
import { paginate, PaginationDto } from '../../common/dto/pagination.dto';
import { canViewAllStaffWork } from '../../common/utils/branch-scope';
import { STAFF_BRIEF_COLUMNS } from '../../common/utils/staff-projection';
import type { CreateExpenseCategoryDto, CreateExpenseDto, UpdateExpenseDto } from './dto/expenses.dto';

/**
 * One row per category name. The picker loads org-wide defaults plus the
 * caller's branch rows, so a branch category with the same name as a default
 * must replace the default rather than appear beside it (the seed used to
 * insert the 10 defaults again on every run; migration 0023 added unique
 * indexes, this keeps any legacy rows from ever doubling in the UI).
 */
export function collapseCategoryDuplicates<
  T extends { id: string; name: string; storeId?: string | null },
>(rows: T[], storeId?: string): T[] {
  const byKey = new Map<string, T>();
  for (const row of rows) {
    const key = row.name.trim().toLowerCase();
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, row);
      continue;
    }
    const rowIsLocal = !!storeId && row.storeId === storeId;
    const existingIsLocal = !!storeId && existing.storeId === storeId;
    if (rowIsLocal && !existingIsLocal) byKey.set(key, row);
  }
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
}

@Injectable()
export class ExpensesService {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async listCategories(storeId?: string) {
    const where = storeId
      ? or(eq(expenseCategories.storeId, storeId), isNull(expenseCategories.storeId))
      : isNull(expenseCategories.storeId);
    const rows = await this.db
      .select()
      .from(expenseCategories)
      .where(where)
      .orderBy(expenseCategories.name, expenseCategories.createdAt);
    return collapseCategoryDuplicates(rows, storeId);
  }

  async createCategory(dto: CreateExpenseCategoryDto) {
    const name = dto.name.trim();
    const nameMatch = sql`lower(btrim(${expenseCategories.name})) = ${name.toLowerCase()}`;
    const scope = dto.storeId
      ? and(eq(expenseCategories.storeId, dto.storeId), nameMatch)
      : and(isNull(expenseCategories.storeId), nameMatch);
    // Idempotent: a second "create" for a name that already exists in the same
    // scope returns that row instead of tripping the 0023 unique index.
    const [existing] = await this.db
      .select()
      .from(expenseCategories)
      .where(scope)
      .limit(1);
    if (existing) return existing;
    try {
      const [cat] = await this.db
        .insert(expenseCategories)
        .values({ ...dto, name })
        .returning();
      return cat;
    } catch (err: any) {
      if (err?.code === '23505') {
        const [raced] = await this.db
          .select()
          .from(expenseCategories)
          .where(scope)
          .limit(1);
        if (raced) return raced;
      }
      throw err;
    }
  }

  async list(
    storeId: string | null | undefined,
    query: PaginationDto & { categoryId?: string; from?: string; to?: string },
    viewer?: { sub: string; role?: string },
  ) {
    const { page, limit, from, to, categoryId } = query;
    const offset = (page - 1) * limit;

    const conditions: any[] = [];
    if (storeId && storeId !== 'all') conditions.push(eq(expenses.storeId, storeId));
    if (from) conditions.push(gte(expenses.expenseDate, new Date(from)));
    if (to) conditions.push(lte(expenses.expenseDate, new Date(to)));
    if (categoryId) conditions.push(eq(expenses.categoryId, categoryId));
    // Managers and above audit every expense in the branch; floor staff only
    // see the ones they logged themselves.
    if (viewer && !canViewAllStaffWork(viewer.role)) {
      conditions.push(eq(expenses.recordedById, viewer.sub));
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined;

    const [data, [{ count }]] = await Promise.all([
      this.db.query.expenses.findMany({
        where,
        with: {
          category: true,
          recordedBy: { columns: STAFF_BRIEF_COLUMNS },
        },
        orderBy: [desc(expenses.expenseDate)],
        limit,
        offset,
      }),
      this.db.select({ count: sql<number>`count(*)` }).from(expenses).where(where),
    ]);

    // Flatten relations for the frontend table — it expects `category.name`,
    // `loggedBy.name`, and a top-level `date` field. `recordedBy` stays in the
    // response because `...e` spreads the row, so it is projected to the
    // identity allow-list above rather than scrubbed here.
    const flattened = data.map((e: any) => ({
      ...e,
      date: e.expenseDate,
      categoryName: e.category?.name,
      staffName: e.recordedBy ? `${e.recordedBy.firstName} ${e.recordedBy.lastName}`.trim() : undefined,
      loggedBy: e.recordedBy
        ? { id: e.recordedBy.id, name: `${e.recordedBy.firstName} ${e.recordedBy.lastName}`.trim() }
        : undefined,
      category: e.category ? { id: e.category.id, name: e.category.name } : undefined,
    }));

    return paginate(flattened, Number(count), page, limit);
  }

  async getById(id: string, storeId?: string, viewer?: { sub: string; role?: string }) {
    const conditions = [eq(expenses.id, id)];
    if (storeId) conditions.push(eq(expenses.storeId, storeId));
    if (viewer && !canViewAllStaffWork(viewer.role)) {
      conditions.push(eq(expenses.recordedById, viewer.sub));
    }
    // `findFirst` answers the row, not an array. Destructuring it as
    // `const [expense] =` threw "TypeError: (intermediate value) is not
    // iterable", so every GET /expenses/:id returned 500.
    const expense = await this.db.query.expenses.findFirst({
      where: and(...conditions),
      with: {
        category: true,
        recordedBy: { columns: STAFF_BRIEF_COLUMNS },
      },
    });
    if (!expense) throw new NotFoundException('Expense not found');
    return {
      ...expense,
      date: expense.expenseDate,
      categoryName: expense.category?.name,
      staffName: expense.recordedBy ? `${expense.recordedBy.firstName} ${expense.recordedBy.lastName}`.trim() : undefined,
      loggedBy: expense.recordedBy
        ? { id: expense.recordedBy.id, name: `${expense.recordedBy.firstName} ${expense.recordedBy.lastName}`.trim() }
        : undefined,
      category: expense.category ? { id: expense.category.id, name: expense.category.name } : undefined,
    };
  }

  async create(dto: CreateExpenseDto, staffId: string) {
    const [expense] = await this.db
      .insert(expenses)
      .values({ ...dto, recordedById: staffId, expenseDate: dto.expenseDate ? new Date(dto.expenseDate) : new Date() })
      .returning();

    // Ledger entry — debit (money out)
    await this.db.insert(ledgerEntries).values({
      storeId: dto.storeId,
      entryType: 'debit',
      category: 'expense',
      amountPesewas: dto.amountPesewas,
      description: dto.description,
      referenceType: 'expense',
      referenceId: expense.id,
      performedById: staffId,
    });

    return expense;
  }

  async update(id: string, dto: UpdateExpenseDto, storeId?: string) {
    const updatePayload: any = { ...dto, updatedAt: new Date() };
    if (dto.expenseDate) {
      updatePayload.expenseDate = new Date(dto.expenseDate);
    }
    const conditions = [eq(expenses.id, id)];
    if (storeId) conditions.push(eq(expenses.storeId, storeId));
    const [expense] = await this.db
      .update(expenses)
      .set(updatePayload)
      .where(and(...conditions))
      .returning();
    if (!expense) throw new NotFoundException('Expense not found');
    return expense;
  }

  async approve(id: string, staffId: string, storeId?: string) {
    const conditions = [eq(expenses.id, id)];
    if (storeId) conditions.push(eq(expenses.storeId, storeId));
    const [expense] = await this.db
      .update(expenses)
      .set({ approvedById: staffId, updatedAt: new Date() })
      .where(and(...conditions))
      .returning();
    if (!expense) throw new NotFoundException('Expense not found');
    return expense;
  }

  async getSummaryByCategory(storeId?: string | null, from?: string, to?: string) {
    const conditions: any[] = [];
    if (storeId && storeId !== 'all') conditions.push(eq(expenses.storeId, storeId));
    if (from) conditions.push(gte(expenses.expenseDate, new Date(from)));
    if (to) conditions.push(lte(expenses.expenseDate, new Date(to)));

    const where = conditions.length > 0 ? and(...conditions) : undefined;

    const byCategory = await this.db
      .select({
        categoryId: expenses.categoryId,
        categoryName: expenseCategories.name,
        total: sql<number>`sum(${expenses.amountPesewas})`,
        count: sql<number>`count(*)`,
      })
      .from(expenses)
      .leftJoin(expenseCategories, eq(expenses.categoryId, expenseCategories.id))
      .where(where)
      .groupBy(expenses.categoryId, expenseCategories.name);

    // Flat totals the frontend StatCards read
    const totalAmountPesewas = byCategory.reduce((sum, c) => sum + Number(c.total), 0);

    // This-month total
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const monthConditions: any[] = [gte(expenses.expenseDate, monthStart)];
    if (storeId && storeId !== 'all') monthConditions.push(eq(expenses.storeId, storeId));

    const [monthRow] = await this.db
      .select({ total: sql<number>`coalesce(sum(${expenses.amountPesewas}), 0)::int` })
      .from(expenses)
      .where(and(...monthConditions));

    return {
      totalAmountPesewas,
      thisMonthPesewas: Number(monthRow?.total ?? 0),
      byCategory,
    };
  }
}
