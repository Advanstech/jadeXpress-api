import {
  Injectable,
  Inject,
  UnauthorizedException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { eq, and, gt, isNull, sql } from 'drizzle-orm';
import * as bcrypt from 'bcrypt';
import { createHash, randomUUID } from 'crypto';
import { DRIZZLE, DrizzleDB } from '../../database/database.module';
import { customers, customerRefreshTokens, staffProfile } from '../../database/schema';
import { JwtPayload } from '../../common/decorators/current-user.decorator';
import { AuthService } from '../auth/auth.service';
import type {
  RegisterDto,
  LoginDto,
  PinLoginDto,
  SetPinDto,
  UpdateProfileDto,
  ChangePasswordDto,
} from './dto/storefront-auth.dto';

type AuthMeta = { ip?: string; userAgent?: string };

/**
 * How long a just-rotated token may be presented again without being read as
 * theft. Same contract as staff refresh: a retry, a crash mid-rotation or a
 * second tab racing the first must not cost the customer every session.
 */
const REFRESH_GRACE_MS = 60_000;

@Injectable()
export class StorefrontAuthService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
    private readonly staffAuth: AuthService,
  ) {}

  async register(dto: RegisterDto) {
    const email = dto.email.toLowerCase();

    const [existing, staff] = await Promise.all([
      this.db
        .select({ id: customers.id })
        .from(customers)
        .where(eq(customers.email, email))
        .limit(1),
      this.db
        .select({ id: staffProfile.id })
        .from(staffProfile)
        // Case-insensitive like activeStaffFor: a staff address with capitals must
        // not slip through and create a customer row that login would then shadow.
        .where(and(sql`lower(${staffProfile.email}) = lower(${email})`, eq(staffProfile.isActive, true)))
        .limit(1),
    ]);

    if (existing.length > 0 || staff.length > 0) {
      throw new ConflictException('An account with this email already exists');
    }

    const passwordHash = await bcrypt.hash(dto.password, 12);

    const [customer] = await this.db
      .insert(customers)
      .values({
        firstName: dto.firstName,
        lastName: dto.lastName,
        email,
        phone: dto.phone,
        passwordHash,
      })
      .returning();

    return this.issueTokens(customer);
  }

  /**
   * The storefront's single password sign-in: staff first, customers second.
   *
   * A staff email always resolves to the staff account and never falls through
   * to a customer row with the same address — otherwise a staff member had two
   * passwords to keep in step and the customer copy silently won. Staff tokens
   * carry `type: 'staff'`, so the same session opens /admin here and the POS.
   */
  async login(dto: LoginDto, meta?: AuthMeta) {
    const email = dto.email.toLowerCase();

    const staff = await this.activeStaffFor(email);
    if (staff) {
      // Delegate with the address as stored, so a capitalised row still matches.
      return this.staffAuth.login({ email: staff.email ?? email, password: dto.password }, meta);
    }

    const [customer] = await this.db
      .select()
      .from(customers)
      .where(eq(customers.email, email))
      .limit(1);

    if (!customer || !customer.passwordHash) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const valid = await bcrypt.compare(dto.password, customer.passwordHash);
    if (!valid) throw new UnauthorizedException('Invalid credentials');
    if (!customer.isActive) throw new UnauthorizedException('Account is deactivated');

    return this.issueTokens(customer);
  }

  /**
   * PIN sign-in, resolved the same way: a staff email is verified against
   * staff_profile (and its lockout), a customer email against customer.pin_hash.
   * Customers set their PIN from the account profile.
   */
  async pinLogin(dto: PinLoginDto, meta?: AuthMeta) {
    const email = dto.email.toLowerCase();

    const staff = await this.activeStaffFor(email);
    if (staff) {
      return this.staffAuth.pinLogin({ email: staff.email ?? email, pin: dto.pin }, meta);
    }

    const [customer] = await this.db
      .select()
      .from(customers)
      .where(eq(customers.email, email))
      .limit(1);

    if (!customer || !customer.isActive) {
      throw new UnauthorizedException('Invalid PIN');
    }
    if (!customer.pinHash) {
      throw new UnauthorizedException(
        'PIN sign-in is not set up for this account. Use your password, or set a PIN from your profile.',
      );
    }

    const now = new Date();
    if (customer.pinLockedUntil && new Date(customer.pinLockedUntil) > now) {
      const minutesLeft = Math.max(
        1,
        Math.ceil((new Date(customer.pinLockedUntil).getTime() - now.getTime()) / 60000),
      );
      throw new UnauthorizedException(
        `Too many failed PIN attempts. Try again in ${minutesLeft} minute${minutesLeft === 1 ? '' : 's'}.`,
      );
    }
    if (customer.pinLockedUntil) {
      // A lapsed lock starts a clean slate — otherwise one typo after the
      // window would immediately re-lock the account for another 15 minutes.
      await this.resetPinLock(customer.id);
      customer.failedPinAttempts = 0;
      customer.pinLockedUntil = null;
    }

    const valid = await bcrypt.compare(dto.pin.trim(), customer.pinHash);
    if (!valid) {
      await this.recordPinFailure(customer.id, customer.failedPinAttempts ?? 0);
      throw new UnauthorizedException('Invalid PIN');
    }

    if ((customer.failedPinAttempts ?? 0) > 0 || customer.pinLockedUntil) {
      await this.resetPinLock(customer.id);
    }

    // Same trick as the POS: remember the digit count so the keypad can
    // auto-submit at 4 or 6 on the next visit.
    const pinLength = dto.pin.trim().length;
    if (customer.pinLength !== pinLength) {
      await this.db
        .update(customers)
        .set({ pinLength, updatedAt: new Date() })
        .where(eq(customers.id, customer.id));
    }

    return this.issueTokens(customer);
  }

  /**
   * Create or replace the signed-in customer's PIN. The account password is
   * required so possession of an open session cannot install a shortcut.
   */
  async setPin(customerId: string, dto: SetPinDto) {
    const [customer] = await this.db
      .select()
      .from(customers)
      .where(eq(customers.id, customerId))
      .limit(1);

    if (!customer) {
      throw new NotFoundException(
        'No customer account for this session. Staff PINs are managed in the POS app.',
      );
    }
    if (!customer.passwordHash) {
      throw new UnauthorizedException('This account has no password to confirm.');
    }

    const valid = await bcrypt.compare(dto.currentPassword, customer.passwordHash);
    if (!valid) throw new UnauthorizedException('Password is incorrect');

    const pinHash = await bcrypt.hash(dto.pin, 12);
    await this.db
      .update(customers)
      .set({
        pinHash,
        pinLength: dto.pin.length,
        failedPinAttempts: 0,
        pinLockedUntil: null,
        updatedAt: new Date(),
      })
      .where(eq(customers.id, customerId));

    return { hasPin: true, pinLength: dto.pin.length };
  }

  private async activeStaffFor(email: string) {
    const [staff] = await this.db
      .select({ id: staffProfile.id, email: staffProfile.email })
      .from(staffProfile)
      // Match the way staff lookup already works (lower on both sides): an
      // address stored with capitals must not fall through to the customer row.
      .where(and(sql`lower(${staffProfile.email}) = lower(${email})`, eq(staffProfile.isActive, true)))
      .limit(1);
    return staff ?? null;
  }

  private async recordPinFailure(customerId: string, currentAttempts: number) {
    const maxAttempts = this.config.get<number>('security.pinMaxAttempts', 5);
    const lockoutMinutes = this.config.get<number>('security.pinLockoutMinutes', 15);
    const newAttempts = currentAttempts + 1;
    const lockUntil =
      newAttempts >= maxAttempts ? new Date(Date.now() + lockoutMinutes * 60 * 1000) : undefined;

    await this.db
      .update(customers)
      .set({
        failedPinAttempts: newAttempts,
        pinLockedUntil: lockUntil,
        updatedAt: new Date(),
      })
      .where(eq(customers.id, customerId));
  }

  private async resetPinLock(customerId: string) {
    await this.db
      .update(customers)
      .set({ failedPinAttempts: 0, pinLockedUntil: null, updatedAt: new Date() })
      .where(eq(customers.id, customerId));
  }

  async refresh(token: string) {
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const [stored] = await this.db
      .select()
      .from(customerRefreshTokens)
      .where(eq(customerRefreshTokens.tokenHash, tokenHash))
      .limit(1);

    if (!stored) throw new UnauthorizedException('Invalid or expired refresh token');

    if (stored.revokedAt) {
      const age = Date.now() - new Date(stored.revokedAt).getTime();
      if (age <= REFRESH_GRACE_MS) {
        // A duplicate inside the grace window is only tolerated while the
        // session is still alive — an explicit sign-out revokes every row and
        // must not be undone by a token presented a second later.
        const [live] = await this.db
          .select({ id: customerRefreshTokens.id })
          .from(customerRefreshTokens)
          .where(
            and(
              eq(customerRefreshTokens.customerId, stored.customerId),
              isNull(customerRefreshTokens.revokedAt),
              gt(customerRefreshTokens.expiresAt, new Date()),
            ),
          )
          .limit(1);
        if (live) {
          const [customer] = await this.db
            .select()
            .from(customers)
            .where(eq(customers.id, stored.customerId))
            .limit(1);
          if (customer?.isActive) {
            // Hand out the next token and leave the session alone.
            return this.issueTokens(customer);
          }
        }
      }

      // Genuine reuse of a retired token — likely theft; revoke ALL sessions.
      await this.db
        .update(customerRefreshTokens)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(customerRefreshTokens.customerId, stored.customerId),
            isNull(customerRefreshTokens.revokedAt),
          ),
        );
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    if (stored.expiresAt < new Date()) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const [customer] = await this.db
      .select()
      .from(customers)
      .where(eq(customers.id, stored.customerId))
      .limit(1);

    if (!customer || !customer.isActive) {
      throw new UnauthorizedException('Account deactivated');
    }

    await this.db
      .update(customerRefreshTokens)
      .set({ revokedAt: new Date() })
      .where(eq(customerRefreshTokens.id, stored.id));

    return this.issueTokens(customer);
  }

  async logout(token: string) {
    const tokenHash = createHash('sha256').update(token).digest('hex');
    await this.db
      .update(customerRefreshTokens)
      .set({ revokedAt: new Date() })
      .where(eq(customerRefreshTokens.tokenHash, tokenHash));
    return { success: true };
  }

  /**
   * `/me` serves both audiences: a staff session (a staff member signing in
   * here to reach /admin) resolves the staff row, everything else the customer
   * row. Staff profiles are read-only from the storefront.
   */
  async getProfile(userId: string, type?: JwtPayload['type']) {
    if (type === 'staff') {
      const [staff] = await this.db
        .select({
          id: staffProfile.id,
          firstName: staffProfile.firstName,
          lastName: staffProfile.lastName,
          email: staffProfile.email,
          phone: staffProfile.phone,
          avatarUrl: staffProfile.avatarUrl,
          role: staffProfile.role,
          storeId: staffProfile.storeId,
          pinHash: staffProfile.pinHash,
        })
        .from(staffProfile)
        .where(eq(staffProfile.id, userId))
        .limit(1);
      if (!staff) throw new NotFoundException('Staff not found');
      const { pinHash, ...rest } = staff;
      return { ...rest, hasPin: !!pinHash, accountType: 'staff' };
    }

    const [customer] = await this.db
      .select()
      .from(customers)
      .where(eq(customers.id, userId))
      .limit(1);
    if (!customer) throw new NotFoundException('Customer not found');
    const { role } = await this.getEffectiveRoleAndStore(customer.email);
    return this.toPublicProfile(customer, role);
  }

  async updateProfile(customerId: string, dto: UpdateProfileDto, type?: JwtPayload['type']) {
    if (type === 'staff') {
      throw new ForbiddenException(
        'Staff profiles are managed in the POS app.',
      );
    }
    const [customer] = await this.db
      .update(customers)
      .set({ ...dto, updatedAt: new Date() })
      .where(eq(customers.id, customerId))
      .returning();
    if (!customer) throw new NotFoundException('Customer not found');

    const { role } = await this.getEffectiveRoleAndStore(customer.email);
    return this.toPublicProfile(customer, role);
  }

  async changePassword(customerId: string, dto: ChangePasswordDto) {
    const [customer] = await this.db
      .select()
      .from(customers)
      .where(eq(customers.id, customerId))
      .limit(1);

    if (!customer || !customer.passwordHash) throw new NotFoundException('Customer not found');

    const valid = await bcrypt.compare(dto.currentPassword, customer.passwordHash);
    if (!valid) throw new UnauthorizedException('Current password is incorrect');

    const newHash = await bcrypt.hash(dto.newPassword, 12);
    await this.db
      .update(customers)
      .set({ passwordHash: newHash, updatedAt: new Date() })
      .where(eq(customers.id, customerId));

    return { success: true };
  }

  private async getEffectiveRoleAndStore(email?: string | null) {
    if (!email) return { role: 'customer', storeId: '' };
    const [staff] = await this.db
      .select({ role: staffProfile.role, storeId: staffProfile.storeId })
      .from(staffProfile)
      .where(and(eq(staffProfile.email, email.toLowerCase()), eq(staffProfile.isActive, true)))
      .limit(1);
    return {
      role: (staff?.role ?? 'customer') as string,
      storeId: staff?.storeId ?? '',
    };
  }

  private toPublicProfile(customer: typeof customers.$inferSelect, role = 'customer') {
    const {
      passwordHash: _passwordHash,
      pinHash: _pinHash,
      pinLength: _pinLength,
      failedPinAttempts: _failedPinAttempts,
      pinLockedUntil: _pinLockedUntil,
      ...rest
    } = customer;
    return {
      ...rest,
      hasPin: !!customer.pinHash,
      accountType: 'customer',
      role,
    };
  }

  private async issueTokens(customer: typeof customers.$inferSelect) {
    // Reached only for emails with no active staff row — StorefrontAuthService
    // hands staff credentials to AuthService, so a storefront-issued session is
    // always a customer token (type: 'customer') carrying no staff role.
    const { role } = await this.getEffectiveRoleAndStore(customer.email);

    const payload: JwtPayload = {
      sub: customer.id,
      role: 'customer',
      storeId: '',
      type: 'customer',
    };

    const accessToken = this.jwtService.sign(payload);

    const rawRefreshToken = randomUUID();
    const tokenHash = createHash('sha256').update(rawRefreshToken).digest('hex');

    const refreshExpiresIn = this.config.getOrThrow<string>('jwt.refreshExpiresIn');
    const days = parseInt(refreshExpiresIn.replace(/\D/g, ''), 10) || 7;
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + days);

    await this.db.insert(customerRefreshTokens).values({
      customerId: customer.id,
      tokenHash,
      expiresAt,
    });

    return {
      accessToken,
      refreshToken: rawRefreshToken,
      expiresIn: this.config.getOrThrow<string>('jwt.expiresIn'),
      customer: this.toPublicProfile(customer, role),
    };
  }
}
