import {
  Injectable,
  Inject,
  NotFoundException,
  UnauthorizedException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { eq, and, desc, sql, gte, lte, ilike, or, inArray } from 'drizzle-orm';
import * as bcrypt from 'bcrypt';
import { DRIZZLE, DrizzleDB } from '../../database/database.module';
import { staffProfile, shiftReconciliation, stores } from '../../database/schema';
import { paginate, PaginationDto } from '../../common/dto/pagination.dto';
import { STAFF_BRIEF_COLUMNS } from '../../common/utils/staff-projection';
import type { CreateStaffDto, UpdateStaffDto, ChangePinDto, ClockInDto, ClockOutDto, BranchSwitchDto } from './dto/staff.dto';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';

import { EmailService } from '../email/email.service';

// Safe staff select — never returns pinHash or passwordHash
const safeSelect = {
  id: staffProfile.id,
  storeId: staffProfile.storeId,
  firstName: staffProfile.firstName,
  lastName: staffProfile.lastName,
  email: staffProfile.email,
  phone: staffProfile.phone,
  role: staffProfile.role,
  isActive: staffProfile.isActive,
  requiresPinChange: staffProfile.requiresPinChange,
  requiresPasswordChange: staffProfile.requiresPasswordChange,
  biometricEnabled: staffProfile.biometricEnabled,
  avatarUrl: staffProfile.avatarUrl,
  licenseNumber: staffProfile.licenseNumber,
  permissionsOverride: staffProfile.permissionsOverride,
  // Payroll & financial fields
  ssnitNumber: staffProfile.ssnitNumber,
  tinNumber: staffProfile.tinNumber,
  bankName: staffProfile.bankName,
  bankAccountName: staffProfile.bankAccountName,
  bankAccountNumber: staffProfile.bankAccountNumber,
  bankBranch: staffProfile.bankBranch,
  mobileMoneyProvider: staffProfile.mobileMoneyProvider,
  mobileMoneyNumber: staffProfile.mobileMoneyNumber,
  basicSalaryPesewas: staffProfile.basicSalaryPesewas,
  employmentType: staffProfile.employmentType,
  employmentDate: staffProfile.employmentDate,
  nextOfKinName: staffProfile.nextOfKinName,
  nextOfKinPhone: staffProfile.nextOfKinPhone,
  nextOfKinRelationship: staffProfile.nextOfKinRelationship,
  payrollEnabled: staffProfile.payrollEnabled,
  createdAt: staffProfile.createdAt,
  updatedAt: staffProfile.updatedAt,
};

// Minimal roster select for the PUBLIC PIN-login picker — only what the
// login screen needs to render staff cards. Email is intentionally excluded:
// the stealth email entry resolves via lookupByEmail instead of scanning
// this list, so the roster never leaks a bulk staff email directory.
const rosterSelect = {
  id: staffProfile.id,
  storeId: staffProfile.storeId,
  firstName: staffProfile.firstName,
  lastName: staffProfile.lastName,
  role: staffProfile.role,
  avatarUrl: staffProfile.avatarUrl,
  // 4 or 6 — lets the phone auto-submit once the PIN is complete.
  pinLength: staffProfile.pinLength,
  requiresPinChange: staffProfile.requiresPinChange,
  requiresPasswordChange: staffProfile.requiresPasswordChange,
};

@Injectable()
export class StaffService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly emailService: EmailService,
  ) {}

  async list(storeId: string | undefined, query: PaginationDto) {
    const { page, limit, search } = query;
    const offset = (page - 1) * limit;
    // storeId undefined → network-wide (owner/manager/root); otherwise a single branch.
    const conditions = [
      ...(storeId ? [eq(staffProfile.storeId, storeId)] : []),
      ...(search?.trim()
        ? [or(
            ilike(staffProfile.firstName, `%${search.trim()}%`),
            ilike(staffProfile.lastName, `%${search.trim()}%`),
            sql`trim(concat_ws(' ', ${staffProfile.firstName}, ${staffProfile.lastName})) ILIKE ${`%${search.trim()}%`}`,
            ilike(staffProfile.email, `%${search.trim()}%`),
            ilike(staffProfile.phone, `%${search.trim()}%`),
          )]
        : []),
    ];
    const where = conditions.length > 0 ? and(...conditions) : undefined;

    const [data, [{ count }]] = await Promise.all([
      this.db.select(safeSelect).from(staffProfile).where(where)
        .orderBy(staffProfile.firstName).limit(limit).offset(offset),
      this.db.select({ count: sql<number>`count(*)` }).from(staffProfile).where(where),
    ]);
    return paginate(data, Number(count), page, limit);
  }

  async getApprovers() {
    return this.db
      .select(rosterSelect)
      .from(staffProfile)
      .where(
        sql`${staffProfile.role}::text IN ('owner', 'manager', 'head_pharmacist', 'supervisor', 'super_admin', 'root')`,
      )
      .orderBy(
        sql`CASE
          WHEN ${staffProfile.role}::text = 'owner' THEN 1
          WHEN ${staffProfile.role}::text = 'manager' THEN 2
          WHEN ${staffProfile.role}::text = 'head_pharmacist' THEN 3
          WHEN ${staffProfile.role}::text = 'supervisor' THEN 4
          ELSE 5
        END`,
        staffProfile.firstName,
      );
  }

  async getRoster(storeId?: string) {
    // No explicit branch → list active staff from every branch so each person
    // can find their own profile on the PIN-login picker (each carries storeId).
    const conditions = [
      eq(staffProfile.isActive, true),
      sql`${staffProfile.role}::text <> 'customer'`,
    ];
    if (storeId) conditions.push(eq(staffProfile.storeId, storeId));

    return this.db
      .select(rosterSelect)
      .from(staffProfile)
      .where(and(...conditions))
      .orderBy(staffProfile.firstName);
  }

  // Resolve a single staff record by email for the stealth login entry.
  // Searches across all stores (super_admin may sit outside the default
  // roster's store). Returns null when not found — the caller must not
  // distinguish "unknown email" from "inactive account" in its response.
  async lookupByEmail(email: string) {
    const [found] = await this.db
      .select({
        ...rosterSelect,
        email: staffProfile.email,
      })
      .from(staffProfile)
      .where(
        and(
          sql`lower(${staffProfile.email}) = lower(${email.trim()})`,
          eq(staffProfile.isActive, true),
          sql`${staffProfile.role}::text <> 'customer'`,
        ),
      )
      .limit(1);
    return found ?? null;
  }

  async getById(id: string, storeId?: string) {
    const conditions = [eq(staffProfile.id, id)];
    if (storeId) conditions.push(eq(staffProfile.storeId, storeId));
    const [staff] = await this.db
      .select(safeSelect)
      .from(staffProfile)
      .where(and(...conditions))
      .limit(1);
    if (!staff) throw new NotFoundException('Staff member not found');
    return staff;
  }

  async assertActiveStore(storeId: string) {
    const [store] = await this.db
      .select({ id: stores.id, status: stores.status })
      .from(stores)
      .where(eq(stores.id, storeId))
      .limit(1);
    if (!store) throw new NotFoundException('Selected branch not found');
    if (store.status !== 'active') {
      throw new BadRequestException('Selected branch is not active');
    }
  }

  async create(dto: CreateStaffDto) {
    const generatedPin = dto.pin ? dto.pin.trim() : Math.floor(100000 + Math.random() * 900000).toString(); // 6 digit PIN
    const generatedPassword = dto.password || Math.random().toString(36).slice(-12);

    const pinHash = await bcrypt.hash(generatedPin, 12);
    const passwordHash = await bcrypt.hash(generatedPassword, 12);

    const [staff] = await this.db
      .insert(staffProfile)
      .values({ 
        ...dto, 
        pinHash, 
        passwordHash,
        requiresPinChange: !dto.pin,
        requiresPasswordChange: !dto.password,
      })
      .returning({
        id: staffProfile.id,
        storeId: staffProfile.storeId,
        firstName: staffProfile.firstName,
        lastName: staffProfile.lastName,
        email: staffProfile.email,
        role: staffProfile.role,
        isActive: staffProfile.isActive,
        createdAt: staffProfile.createdAt,
      });

    if (staff.email) {
      this.emailService.sendWelcomeEmail({
        to: staff.email,
        firstName: staff.firstName,
        temporaryPin: generatedPin,
        temporaryPassword: !dto.password ? generatedPassword : undefined,
      }).catch(err => {
        // Log but don't fail the request if email fails
        console.error('Failed to send welcome email', err);
      });
    }

    return staff;
  }

  async update(id: string, dto: UpdateStaffDto, storeId?: string) {
    const conditions = [eq(staffProfile.id, id)];
    if (storeId) conditions.push(eq(staffProfile.storeId, storeId));
    const [staff] = await this.db
      .update(staffProfile)
      .set({ ...dto, updatedAt: new Date() })
      .where(and(...conditions))
      .returning(safeSelect);
    if (!staff) throw new NotFoundException('Staff member not found');
    return staff;
  }

  async deactivate(id: string, storeId?: string) {
    const conditions = [eq(staffProfile.id, id)];
    if (storeId) conditions.push(eq(staffProfile.storeId, storeId));
    const [staff] = await this.db
      .update(staffProfile)
      .set({ isActive: false, updatedAt: new Date() })
      .where(and(...conditions))
      .returning(safeSelect);
    if (!staff) throw new NotFoundException('Staff member not found');
    return staff;
  }

  async delete(id: string, reassignedToId?: string, storeId?: string) {
    const conditions = [eq(staffProfile.id, id)];
    if (storeId) conditions.push(eq(staffProfile.storeId, storeId));
    const [staff] = await this.db
      .select(safeSelect)
      .from(staffProfile)
      .where(and(...conditions))
      .limit(1);
    if (!staff) throw new NotFoundException('Staff member not found');

    // Resolve all foreign keys that reference staff_profile.id before deleting,
    // so the database doesn't throw a 500 FK violation.
    const fkResult = await this.db.execute(sql`
      SELECT tc.table_name, kcu.column_name, c.is_nullable
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
      JOIN information_schema.constraint_column_usage ccu
        ON tc.constraint_name = ccu.constraint_name
        AND tc.table_schema = ccu.table_schema
      JOIN information_schema.columns c
        ON c.table_schema = tc.table_schema
        AND c.table_name = tc.table_name
        AND c.column_name = kcu.column_name
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND ccu.table_name = 'staff_profile'
        AND ccu.column_name = 'id'
        AND tc.table_schema = current_schema()
    `);
    const fkRows = ((fkResult as any).rows ?? []) as any[];

    const ownedChildTables = new Set([
      'refresh_token',
      'otp_token',
      'payslip',
      'shift_reconciliation',
    ]);
    const blocked: string[] = [];

    for (const row of fkRows) {
      const table = String(row.table_name);
      const column = String(row.column_name);
      const isNullable = String(row.is_nullable).toUpperCase() === 'YES';
      if (table === 'staff_profile') continue;

      if (ownedChildTables.has(table)) {
        await this.db.execute(sql`DELETE FROM ${sql.raw(`"${table}"`)} WHERE ${sql.raw(`"${column}"`)} = ${id}`);
      } else if (table === 'sale' && column === 'cashier_id' && reassignedToId) {
        await this.db.execute(sql`UPDATE "sale" SET "cashier_id" = ${reassignedToId} WHERE "cashier_id" = ${id}`);
      } else if (isNullable) {
        await this.db.execute(sql`UPDATE ${sql.raw(`"${table}"`)} SET ${sql.raw(`"${column}"`)} = NULL WHERE ${sql.raw(`"${column}"`)} = ${id}`);
      } else {
        const countResult = await this.db.execute(sql`SELECT count(*)::int as count FROM ${sql.raw(`"${table}"`)} WHERE ${sql.raw(`"${column}"`)} = ${id}`);
        const countRes = (countResult as any).rows?.[0];
        if (countRes && (countRes as any).count > 0) blocked.push(`${table}.${column}`);
      }
    }

    if (blocked.length > 0) {
      throw new ConflictException(
        `Cannot delete staff member because they are referenced by: ${blocked.join(', ')}`,
      );
    }

    await this.db
      .delete(staffProfile)
      .where(eq(staffProfile.id, id));

    return { success: true, message: 'Staff member deleted' };
  }

  async generateTemporaryPin(id: string, storeId?: string) {
    const conditions = [eq(staffProfile.id, id)];
    if (storeId) conditions.push(eq(staffProfile.storeId, storeId));
    const [staff] = await this.db.select().from(staffProfile).where(and(...conditions)).limit(1);
    if (!staff) throw new NotFoundException('Staff member not found');

    const rawPin = Math.floor(1000 + Math.random() * 9000).toString().trim(); // 4 digits
    const pinHash = await bcrypt.hash(rawPin, 12);

    await this.db
      .update(staffProfile)
      .set({
        pinHash,
        failedPinAttempts: 0,
        pinLockedUntil: null,
        requiresPinChange: true,
        updatedAt: new Date(),
      })
      .where(eq(staffProfile.id, id));

    return { success: true, temporaryPin: rawPin };
  }

  async getActivities(
    id: string,
    storeId?: string,
    paging?: { limit?: number; offset?: number },
  ) {
    const { auditLogs } = await import('../../database/schema');

    const limit = Math.min(Math.max(paging?.limit ?? 60, 1), 100);
    const offset = Math.max(paging?.offset ?? 0, 0);
    // Fetch enough of both sources to satisfy the requested window after the
    // merge+sort. Capped so a pathological history cannot pull the whole table.
    const fetchDepth = Math.min(offset + limit, 500);

    // Verify the staff member belongs to the caller's store
    const staffConditions = [eq(staffProfile.id, id)];
    if (storeId) staffConditions.push(eq(staffProfile.storeId, storeId));
    const [staffMember] = await this.db
      .select({ id: staffProfile.id })
      .from(staffProfile)
      .where(and(...staffConditions))
      .limit(1);
    if (!staffMember) throw new NotFoundException('Staff member not found');

    // Fetch audit logs for this staff member
    const logs = await this.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.staffId, id))
      .orderBy(desc(auditLogs.createdAt))
      .limit(fetchDepth);

    // Also fetch shift events as activity items
    const shifts = await this.db
      .select()
      .from(shiftReconciliation)
      .where(eq(shiftReconciliation.staffId, id))
      .orderBy(desc(shiftReconciliation.clockIn))
      .limit(Math.min(fetchDepth, 200));

    const shiftEvents = shifts.flatMap((s) => {
      const events: any[] = [{
        id: `shift-in-${s.id}`,
        action: 'clock_in',
        entityType: 'shift',
        entityId: s.id,
        createdAt: s.clockIn,
        newData: { openingFloat: s.openingFloat },
      }];
      if (s.clockOut) {
        events.push({
          id: `shift-out-${s.id}`,
          action: 'clock_out',
          entityType: 'shift',
          entityId: s.id,
          createdAt: s.clockOut,
        });
      }
      return events;
    });

    // Merge and sort all activity events by date descending, then page.
    const combined = [...logs, ...shiftEvents]
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(offset, offset + limit);

    return combined;
  }

  async getAuditStats(storeId: string, query: { from?: string; to?: string }) {
    const { auditLogs } = await import('../../database/schema');
    const conditions = [eq(auditLogs.storeId, storeId)];
    if (query.from) conditions.push(gte(auditLogs.createdAt, new Date(query.from)));
    if (query.to) {
      const endOfDay = new Date(query.to);
      endOfDay.setHours(23, 59, 59, 999);
      conditions.push(lte(auditLogs.createdAt, endOfDay));
    }
    const where = and(...conditions);

    const [actionCounts, [summary]] = await Promise.all([
      this.db
        .select({
          action: auditLogs.action,
          count: sql<number>`count(*)`,
        })
        .from(auditLogs)
        .where(where)
        .groupBy(auditLogs.action),
      this.db
        .select({
          uniqueStaff: sql<number>`count(distinct ${auditLogs.staffId})`,
          total: sql<number>`count(*)`,
        })
        .from(auditLogs)
        .where(where),
    ]);

    let sales = 0;
    let voided = 0;
    let refunds = 0;
    let logins = 0;
    let overrides = 0;

    for (const row of actionCounts) {
      const cnt = Number(row.count) || 0;
      if (row.action === 'SALE_COMPLETED') sales += cnt;
      else if (row.action === 'SALE_VOIDED') voided += cnt;
      else if (row.action === 'REFUND_PROCESSED') refunds += cnt;
      else if (row.action === 'CLOCK_IN' || row.action === 'LOGIN') logins += cnt;
      else if (row.action === 'OVERRIDE' || row.action === 'CHANGE_PASSWORD' || row.action === 'CHANGE_PIN') overrides += cnt;
    }

    return {
      total: Number(summary?.total || 0),
      sales,
      voided,
      refunds,
      logins,
      overrides,
      uniqueStaff: Number(summary?.uniqueStaff || 0),
    };
  }

  async getAllAuditLogs(storeId: string, query: PaginationDto & { from?: string; to?: string; action?: string }) {
    const { auditLogs, staffProfile } = await import('../../database/schema');
    const { page, limit, from, to, action, search } = query;
    const offset = (page - 1) * limit;

    const conditions = [eq(auditLogs.storeId, storeId)];
    if (from) conditions.push(gte(auditLogs.createdAt, new Date(from)));
    if (to) {
      const endOfDay = new Date(to);
      endOfDay.setHours(23, 59, 59, 999);
      conditions.push(lte(auditLogs.createdAt, endOfDay));
    }
    if (action && action !== 'all') conditions.push(eq(auditLogs.action, action));
    if (search) {
      conditions.push(
        or(
          ilike(auditLogs.action, `%${search}%`),
          ilike(auditLogs.entityType, `%${search}%`),
          ilike(auditLogs.entityId, `%${search}%`),
          sql`${auditLogs.newData}::text ILIKE ${'%' + search + '%'}`,
          ilike(staffProfile.firstName, `%${search}%`),
          ilike(staffProfile.lastName, `%${search}%`),
        )!,
      );
    }

    const where = and(...conditions);

    const [data, [{ count }]] = await Promise.all([
      this.db.query.auditLogs.findMany({
        where,
        with: {
          // The feed shows who acted and in what capacity — an identity brief.
          // Reading the whole row and deleting two hash columns afterwards used
          // to leak salary, bank, SSNIT/TIN and next-of-kin to every device
          // that could open Activity Logs.
          staff: { columns: STAFF_BRIEF_COLUMNS },
          store: { columns: { id: true, name: true, code: true } },
        },
        orderBy: [desc(auditLogs.createdAt)],
        limit,
        offset,
      }),
      this.db.select({ count: sql<number>`count(*)` })
        .from(auditLogs)
        .leftJoin(staffProfile, eq(staffProfile.id, auditLogs.staffId))
        .where(where),
    ]);

    return paginate(data, Number(count), page, limit);
  }

  /**
   * Record a user's branch switch. The target store is `user.storeId` — already
   * swapped to the X-Store-Id value by StoreScopeGuard + CurrentUser, so it is
   * guaranteed to be a real, active branch this role may operate in. The log is
   * written against the TARGET branch so it appears in that branch's audit feed.
   */
  async recordBranchSwitch(user: JwtPayload, dto: BranchSwitchDto) {
    const { auditLogs } = await import('../../database/schema');
    const ids = [user.storeId, dto.fromStoreId].filter((x): x is string => Boolean(x));
    const rows = await this.db
      .select({ id: stores.id, name: stores.name, code: stores.code })
      .from(stores)
      .where(inArray(stores.id, ids));
    const label = (id?: string | null) => {
      const s = rows.find((r) => r.id === id);
      return s ? `${s.code} — ${s.name}` : null;
    };

    const [log] = await this.db.insert(auditLogs).values({
      staffId: user.sub,
      storeId: user.storeId,
      action: 'BRANCH_SWITCH',
      entityType: 'store',
      entityId: user.storeId,
      newData: {
        fromStoreId: dto.fromStoreId ?? null,
        fromStoreName: label(dto.fromStoreId),
        toStoreId: user.storeId,
        toStoreName: label(user.storeId),
      },
    }).returning();

    return log;
  }

  async resendCredentials(id: string, storeId?: string) {
    const conditions = [eq(staffProfile.id, id)];
    if (storeId) conditions.push(eq(staffProfile.storeId, storeId));
    const [staff] = await this.db.select().from(staffProfile).where(and(...conditions)).limit(1);
    if (!staff) throw new NotFoundException('Staff member not found');
    if (!staff.email) throw new NotFoundException('Staff member has no email address on record');

    const rawPin = Math.floor(1000 + Math.random() * 9000).toString().trim();
    const pinHash = await bcrypt.hash(rawPin, 12);

    await this.db
      .update(staffProfile)
      .set({ pinHash, requiresPinChange: true, updatedAt: new Date() })
      .where(eq(staffProfile.id, id));

    this.emailService.sendWelcomeEmail({
      to: staff.email,
      firstName: staff.firstName,
      temporaryPin: rawPin,
    }).catch((err) => {
      console.error('Failed to resend welcome email', err);
    });

    return { success: true, message: `Welcome email with new temporary PIN sent to ${staff.email}` };
  }

  async clockIn(staffId: string, dto: ClockInDto) {
    const [shift] = await this.db
      .insert(shiftReconciliation)
      .values({
        staffId,
        storeId: dto.storeId,
        status: 'open',
        clockIn: new Date(),
        openingFloat: dto.openingFloat,
      })
      .returning();

    const { auditLogs } = await import('../../database/schema');
    await this.db.insert(auditLogs).values({
      staffId,
      storeId: dto.storeId,
      action: 'CLOCK_IN',
      entityType: 'shift',
      entityId: shift.id,
      newData: { openingFloat: dto.openingFloat },
    });

    return shift;
  }

  async clockOut(staffId: string, dto: ClockOutDto) {
    const [shift] = await this.db
      .update(shiftReconciliation)
      .set({ status: 'closed', clockOut: new Date(), updatedAt: new Date() })
      .where(and(eq(shiftReconciliation.id, dto.shiftId), eq(shiftReconciliation.staffId, staffId)))
      .returning();
    if (!shift) throw new NotFoundException('Active shift not found');

    const { auditLogs } = await import('../../database/schema');
    await this.db.insert(auditLogs).values({
      staffId,
      storeId: shift.storeId,
      action: 'CLOCK_OUT',
      entityType: 'shift',
      entityId: shift.id,
      newData: { shiftId: shift.id },
    });

    return shift;
  }

  async getActiveShift(staffId: string, storeId: string) {
    const [shift] = await this.db
      .select()
      .from(shiftReconciliation)
      .where(
        and(
          eq(shiftReconciliation.staffId, staffId),
          eq(shiftReconciliation.storeId, storeId),
          eq(shiftReconciliation.status, 'open'),
        ),
      )
      .limit(1);
    return shift ?? null;
  }

  async getShiftHistory(staffId: string, limit = 20, storeId?: string) {
    const conditions = [eq(shiftReconciliation.staffId, staffId)];
    if (storeId) conditions.push(eq(shiftReconciliation.storeId, storeId));
    return this.db
      .select()
      .from(shiftReconciliation)
      .where(and(...conditions))
      .orderBy(desc(shiftReconciliation.clockIn))
      .limit(limit);
  }
}
