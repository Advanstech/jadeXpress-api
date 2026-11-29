import {
  Injectable,
  UnauthorizedException,
  NotFoundException,
  Inject,
  Logger,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { eq, and, isNull, lt } from 'drizzle-orm';
import * as bcrypt from 'bcrypt';
import { randomInt, createHash } from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { DRIZZLE, DrizzleDB } from '../../database/database.module';
import { staffProfile, refreshTokens, otpTokens, auditLogs } from '../../database/schema';
import { JwtPayload } from '../../common/decorators/current-user.decorator';
import type { LoginDto, PinLoginDto, PinVerifyDto, ChangePinDto, ChangePasswordDto } from './dto/auth.dto';

import { EmailService } from '../email/email.service';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
    private readonly emailService: EmailService,
  ) {}

  // ── Email + Password login (manager/owner web portal) ─────────────────────
  async login(dto: LoginDto, meta?: { ip?: string; userAgent?: string }) {
    const where = dto.staffId
      ? eq(staffProfile.id, dto.staffId)
      : eq(staffProfile.email, dto.email!.toLowerCase());
    const [staff] = await this.db
      .select()
      .from(staffProfile)
      .where(where)
      .limit(1);

    if (!staff || !staff.passwordHash) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const valid = await bcrypt.compare(dto.password, staff.passwordHash);
    if (!valid) throw new UnauthorizedException('Invalid credentials');
    if (!staff.isActive) throw new UnauthorizedException('Account is deactivated');

    await this.recordLogin(staff, 'password', meta);
    return this.issueTokens(staff);
  }

  // ── PIN login (POS cashier login — fastest path) ──────────────────────────
  async pinLogin(dto: PinLoginDto, meta?: { ip?: string; userAgent?: string }) {
    let staff: typeof staffProfile.$inferSelect | undefined;

    if (dto.staffId && dto.storeId) {
      // First try exact staffId + storeId match
      [staff] = await this.db
        .select()
        .from(staffProfile)
        .where(
          and(
            eq(staffProfile.id, dto.staffId),
            eq(staffProfile.storeId, dto.storeId),
          ),
        )
        .limit(1);

      // If no match, check if this is a super_admin/root — they can log
      // into any store's POS, so fall back to staffId-only lookup.
      if (!staff) {
        [staff] = await this.db
          .select()
          .from(staffProfile)
          .where(eq(staffProfile.id, dto.staffId))
          .limit(1);

        if (staff && !['super_admin', 'root'].includes(staff.role)) {
          staff = undefined; // Not a global admin — reject cross-store login
        }
      }
    } else if (dto.email) {
      [staff] = await this.db
        .select()
        .from(staffProfile)
        .where(eq(staffProfile.email, dto.email.toLowerCase()))
        .limit(1);
    }

    if (!staff) throw new NotFoundException('Staff not found');
    if (!staff.isActive) throw new UnauthorizedException('Account is deactivated');
    if (!staff.pinHash) {
      throw new UnauthorizedException(
        'PIN sign-in is not set up for this account. Use your password instead.',
      );
    }

    const now = new Date();
    if (staff.pinLockedUntil && new Date(staff.pinLockedUntil) > now) {
      const minutesLeft = Math.max(
        1,
        Math.ceil((new Date(staff.pinLockedUntil).getTime() - now.getTime()) / 60000),
      );
      throw new UnauthorizedException(
        `Account is temporarily locked after too many failed PIN attempts. Try again in ${minutesLeft} minute${minutesLeft === 1 ? '' : 's'}.`,
      );
    }

    const valid = await bcrypt.compare(dto.pin.trim(), staff.pinHash);
    if (!valid) {
      await this.recordPinFailure(staff.id, staff.failedPinAttempts ?? 0);
      throw new UnauthorizedException('Invalid PIN');
    }

    // Skip the write entirely on the common path (attempts already 0) —
    // saves a full DB round-trip on every POS login.
    if ((staff.failedPinAttempts ?? 0) > 0 || staff.pinLockedUntil) {
      await this.resetPinLock(staff.id);
    }
    await this.recordLogin(staff, 'pin', meta);
    return this.issueTokens(staff);
  }

  // ── PIN verify — manager override (does NOT issue tokens, just validates) ─
  async verifyPin(dto: PinVerifyDto): Promise<{ valid: boolean; role: string }> {
    const [staff] = await this.db
      .select()
      .from(staffProfile)
      .where(eq(staffProfile.id, dto.staffId))
      .limit(1);

    if (!staff || !staff.isActive || !staff.pinHash) {
      return { valid: false, role: '' };
    }

    const now = new Date();
    if (staff.pinLockedUntil && new Date(staff.pinLockedUntil) > now) {
      return { valid: false, role: '' };
    }

    const valid = await bcrypt.compare(dto.pin.trim(), staff.pinHash);
    if (!valid) {
      await this.recordPinFailure(staff.id, staff.failedPinAttempts ?? 0);
      return { valid: false, role: '' };
    }

    if ((staff.failedPinAttempts ?? 0) > 0 || staff.pinLockedUntil) {
      await this.resetPinLock(staff.id);
    }
    return { valid, role: staff.role };
  }

  // ── Refresh token ─────────────────────────────────────────────────────────
  private async rotateRefreshToken(stored: typeof refreshTokens.$inferSelect) {
    const token = uuidv4();
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const expiresIn = this.config.getOrThrow<string>('jwt.refreshExpiresIn');
    const days = parseInt(expiresIn.replace(/\D/g, ''), 10) || 7;
    const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

    const rotated = await this.db.transaction(async (tx) => {
      // Retire the token that was just presented. The row is kept — with its
      // original hash — so a genuine replay of it is still detectable below.
      const retired = await tx
        .update(refreshTokens)
        .set({ revokedAt: new Date() })
        .where(
          and(eq(refreshTokens.id, stored.id), isNull(refreshTokens.revokedAt)),
        )
        .returning({ id: refreshTokens.id });
      if (!retired.length) return false;

      // One live session per staff member: signing in on the phone retires the
      // till's token, and vice versa. Sweep before inserting, never after —
      // the replacement must not be revoked the instant it is created.
      await tx
        .update(refreshTokens)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(refreshTokens.staffId, stored.staffId),
            isNull(refreshTokens.revokedAt),
          ),
        );

      await tx.insert(refreshTokens).values({
        staffId: stored.staffId,
        tokenHash,
        expiresAt,
        deviceInfo: stored.deviceInfo,
      });
      return true;
    });

    if (!rotated) throw new UnauthorizedException('Invalid or expired refresh token');
    return { token, tokenHash, expiresAt };
  }

  async refresh(token: string) {
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const [stored] = await this.db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, tokenHash))
      .limit(1);

    if (!stored) throw new UnauthorizedException('Invalid or expired refresh token');

    // Keep expired rows until rotation so concurrent requests cannot turn a
    // valid session into a false reuse-detection failure after expiration.
    if (stored.revokedAt) {
      await this.db
        .update(refreshTokens)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(refreshTokens.staffId, stored.staffId),
            isNull(refreshTokens.revokedAt),
          ),
        );
      this.logger.warn(
        `Refresh token reuse detected for staff ${stored.staffId} — all sessions revoked`,
      );
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    // A failed database write must not destroy the still-valid session.
    const replacement = await this.rotateRefreshToken(stored);

    // Occasional cleanup — purge expired tokens ~10% of the time instead of
    // paying for a full-table DELETE on every refresh.
    if (Math.random() < 0.1) {
      await this.db
        .delete(refreshTokens)
        .where(lt(refreshTokens.expiresAt, new Date()));
    }

    // Never issue an access token until the replacement has been persisted.
    const [staff] = await this.db
      .select()
      .from(staffProfile)
      .where(eq(staffProfile.id, stored.staffId))
      .limit(1);

    if (!staff?.isActive) throw new UnauthorizedException('Account deactivated');

    return this.issueTokens(staff, {
      token: replacement.token,
      expiresAt: replacement.expiresAt,
    });
  }

  // ── Revoke refresh token (logout) ─────────────────────────────────────────
  async logout(refreshTokenString: string) {
    const tokenHash = createHash('sha256').update(refreshTokenString).digest('hex');
    await this.db
      .delete(refreshTokens)
      .where(eq(refreshTokens.tokenHash, tokenHash));
    return { success: true };
  }

  // ── PIN Change ──────────────────────────────────────────────────────────────
  async changePin(staffId: string, storeId: string, dto: ChangePinDto) {
    const [staff] = await this.db
      .select()
      .from(staffProfile)
      .where(
        and(
          eq(staffProfile.id, staffId),
          eq(staffProfile.storeId, storeId),
        ),
      )
      .limit(1);

    if (!staff) throw new NotFoundException('Staff not found');

    const valid = await bcrypt.compare(dto.currentPin.trim(), staff.pinHash);
    if (!valid) throw new UnauthorizedException('Incorrect current PIN');

    const newPinHash = await bcrypt.hash(dto.newPin.trim(), 12);
    
    await this.db
      .update(staffProfile)
      .set({
        pinHash: newPinHash,
        requiresPinChange: false,
        failedPinAttempts: 0,
        pinLockedUntil: null,
      })
      .where(eq(staffProfile.id, staffId));

    await this.db.insert(auditLogs).values({
      staffId,
      storeId,
      action: 'CHANGE_PIN',
      entityType: 'staff',
      entityId: staffId,
      newData: {},
    });

    return { success: true };
  }

  // ── Password Change ─────────────────────────────────────────────────────────
  async changePassword(staffId: string, storeId: string, dto: ChangePasswordDto) {
    const [staff] = await this.db
      .select()
      .from(staffProfile)
      .where(
        and(
          eq(staffProfile.id, staffId),
          eq(staffProfile.storeId, storeId),
        ),
      )
      .limit(1);

    if (!staff || !staff.passwordHash) throw new NotFoundException('Staff not found');

    const valid = await bcrypt.compare(dto.currentPassword, staff.passwordHash);
    if (!valid) throw new UnauthorizedException('Incorrect current Password');

    const newPasswordHash = await bcrypt.hash(dto.newPassword, 12);
    
    await this.db
      .update(staffProfile)
      .set({ passwordHash: newPasswordHash, requiresPasswordChange: false })
      .where(eq(staffProfile.id, staffId));

    await this.db.insert(auditLogs).values({
      staffId,
      storeId,
      action: 'CHANGE_PASSWORD',
      entityType: 'staff',
      entityId: staffId,
      newData: {},
    });

    return { success: true };
  }

  // ── Credential Recovery (Forgot / Reset) ──────────────────────────────────
  async forgotCredential(email: string, type: 'pin' | 'password') {
    const [staff] = await this.db
      .select()
      .from(staffProfile)
      .where(eq(staffProfile.email, email.toLowerCase()))
      .limit(1);

    if (!staff) {
      // Return success anyway to prevent email enumeration
      return { success: true };
    }

    const otpCode = randomInt(100000, 1000000).toString();
    const codeHash = await bcrypt.hash(otpCode, 12);

    // Log OTP to server console in development only — never leak codes in prod logs
    if (this.config.get('app.nodeEnv') !== 'production') {
      this.logger.log(`-------------------------------------------------------`);
      this.logger.log(`🔐 OTP GENERATED — type: ${type.toUpperCase()}`);
      this.logger.log(`   Staff: ${staff.firstName} ${staff.lastName} <${staff.email}>`);
      this.logger.log(`   OTP Code: ${otpCode} (expires in 15 minutes)`);
      this.logger.log(`-------------------------------------------------------`);
    }

    // Expire in 15 mins
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + 15);

    await this.db.insert(otpTokens).values({
      staffId: staff.id,
      codeHash,
      channel: 'email',
      expiresAt,
    });

    await this.emailService.sendOtpEmail({
      to: staff.email!,
      firstName: staff.firstName,
      otpCode,
      type,
    });

    return { success: true };
  }

  async resetCredential(email: string, otpCode: string, newSecret: string, type: 'pin' | 'password') {
    const [staff] = await this.db
      .select()
      .from(staffProfile)
      .where(eq(staffProfile.email, email.toLowerCase()))
      .limit(1);

    if (!staff) throw new UnauthorizedException('Invalid or expired OTP');

    // Find valid OTP
    const tokens = await this.db
      .select()
      .from(otpTokens)
      .where(
        and(
          eq(otpTokens.staffId, staff.id),
          eq(otpTokens.channel, 'email'),
        )
      );

    const now = new Date();
    let validToken = null;

    for (const token of tokens) {
      if (token.usedAt || token.expiresAt < now) continue;
      const isValid = await bcrypt.compare(otpCode.trim(), token.codeHash);
      if (isValid) {
        validToken = token;
        break;
      }
    }

    if (!validToken) throw new UnauthorizedException('Invalid or expired OTP');

    // Mark as used
    await this.db.update(otpTokens).set({ usedAt: now }).where(eq(otpTokens.id, validToken.id));

    // Update credential
    const trimmedSecret = newSecret.trim();
    const newHash = await bcrypt.hash(trimmedSecret, 12);
    if (type === 'pin') {
      if (trimmedSecret.length < 4 || trimmedSecret.length > 6 || !/^\d+$/.test(trimmedSecret)) {
        throw new UnauthorizedException('Invalid PIN format');
      }
      await this.db.update(staffProfile).set({ pinHash: newHash, requiresPinChange: false }).where(eq(staffProfile.id, staff.id));
    } else {
      if (newSecret.length < 8) {
        throw new UnauthorizedException('Password must be at least 8 characters');
      }
      await this.db.update(staffProfile).set({ passwordHash: newHash, requiresPasswordChange: false }).where(eq(staffProfile.id, staff.id));
    }

    return { success: true };
  }

  // ── Internal: PIN lockout helpers ─────────────────────────────────────────
  private async recordPinFailure(staffId: string, currentAttempts: number) {
    const maxAttempts = this.config.get<number>('security.pinMaxAttempts', 5);
    const lockoutMinutes = this.config.get<number>('security.pinLockoutMinutes', 15);
    const newAttempts = currentAttempts + 1;
    const lockUntil = newAttempts >= maxAttempts ? new Date(Date.now() + lockoutMinutes * 60 * 1000) : undefined;

    await this.db
      .update(staffProfile)
      .set({
        failedPinAttempts: newAttempts,
        pinLockedUntil: lockUntil,
        updatedAt: new Date(),
      })
      .where(eq(staffProfile.id, staffId));
  }

  private async resetPinLock(staffId: string) {
    await this.db
      .update(staffProfile)
      .set({ failedPinAttempts: 0, pinLockedUntil: null, updatedAt: new Date() })
      .where(eq(staffProfile.id, staffId));
  }

  // ── Internal: audit the successful login — never block auth on failure ────
  private async recordLogin(
    staff: typeof staffProfile.$inferSelect,
    method: 'password' | 'pin',
    meta?: { ip?: string; userAgent?: string },
  ) {
    try {
      await this.db.insert(auditLogs).values({
        staffId: staff.id,
        storeId: staff.storeId,
        action: 'LOGIN',
        entityType: 'staff',
        entityId: staff.id,
        newData: { method },
        ipAddress: meta?.ip,
        userAgent: meta?.userAgent,
      });
    } catch (err) {
      this.logger.warn(`Failed to record login audit for staff ${staff.id}`, err);
    }
  }

  // ── Internal: sign access + refresh tokens ────────────────────────────────
  private async issueTokens(staff: typeof staffProfile.$inferSelect, existingToken?: { token: string; expiresAt: Date }) {
    const payload: JwtPayload = {
      sub: staff.id,
      role: staff.role,
      storeId: staff.storeId,
    };

    const accessToken = this.jwtService.sign(payload);

    let rawRefreshToken: string;
    let expiresAt: Date;
    if (existingToken) {
      rawRefreshToken = existingToken.token;
      expiresAt = existingToken.expiresAt;
    } else {
      rawRefreshToken = uuidv4();
      const tokenHash = createHash('sha256').update(rawRefreshToken).digest('hex');

      // Parse refreshExpiresIn (e.g. "7d", "30d") into a Date
      const refreshExpiresIn = this.config.getOrThrow<string>('jwt.refreshExpiresIn');
      const days = parseInt(refreshExpiresIn.replace(/\D/g, ''), 10) || 7;
      expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

      await this.db.insert(refreshTokens).values({
        staffId: staff.id,
        tokenHash,
        expiresAt,
      });
    }

    return {
      accessToken,
      refreshToken: rawRefreshToken,
      expiresIn: this.config.getOrThrow<string>('jwt.expiresIn'), // e.g. "15m"
      staff: {
        id: staff.id,
        firstName: staff.firstName,
        lastName: staff.lastName,
        role: staff.role,
        storeId: staff.storeId,
        avatarUrl: staff.avatarUrl,
        requiresPinChange: staff.requiresPinChange,
        requiresPasswordChange: staff.requiresPasswordChange,
      },
    };
  }
}
