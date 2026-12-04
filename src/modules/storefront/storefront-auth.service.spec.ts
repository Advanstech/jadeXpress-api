import { createHash } from 'crypto';
import { UnauthorizedException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { StorefrontAuthService } from './storefront-auth.service';
import { customers, customerRefreshTokens, staffProfile } from '../../database/schema';

const customer = {
  id: 'customer-id',
  email: 'shopper@example.com',
  firstName: 'Ama',
  lastName: 'Mensah',
  phone: null,
  avatarUrl: null,
  isActive: true,
  passwordHash: 'hash',
  pinHash: null,
  pinLength: null,
  failedPinAttempts: 0,
  pinLockedUntil: null,
};

/**
 * The refresh path touches four reads (token, live sibling, customer, staff
 * role) and two writes (revoke, insert). They are distinguished by table and
 * by whether a field list was selected, mirroring the service's own queries.
 */
function createService({ liveRows = [] as Array<{ id: string }> } = {}) {
  const stored = {
    id: 'refresh-id',
    customerId: customer.id,
    tokenHash: createHash('sha256').update('original-refresh-token').digest('hex'),
    expiresAt: new Date('2099-01-01'),
    revokedAt: null as Date | null,
  };

  const db = {
    select: vi.fn((fields?: unknown) => ({
      from: vi.fn((table) => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => {
            if (table === customerRefreshTokens) return fields ? liveRows : [stored];
            if (table === customers) return [customer];
            if (table === staffProfile) return [];
            return [];
          }),
        })),
      })),
    })),
    update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(async () => []) })) })),
    insert: vi.fn(() => ({ values: vi.fn(async () => undefined) })),
  };

  const jwtService = { sign: vi.fn(() => 'access-token') };
  const config = {
    getOrThrow: vi.fn((key: string) => (key === 'jwt.refreshExpiresIn' ? '7d' : '15m')),
  };

  return {
    service: new StorefrontAuthService(db as any, jwtService as any, config as any, {} as any),
    stored,
    db,
  };
}

describe('StorefrontAuthService.refresh', () => {
  it('rotates the token and retires the row it replaced', async () => {
    const { service, db } = createService();

    const result = await service.refresh('original-refresh-token');

    expect(result.accessToken).toBe('access-token');
    expect(result.refreshToken).not.toBe('original-refresh-token');
    expect(result.customer.id).toBe(customer.id);
    expect(db.update).toHaveBeenCalledWith(customerRefreshTokens);
    expect(db.insert).toHaveBeenCalledWith(customerRefreshTokens);
  });

  it('a duplicate inside grace mints the next token without ending the session', async () => {
    const { service, stored, db } = createService({ liveRows: [{ id: 'live-child' }] });
    stored.revokedAt = new Date();

    const result = await service.refresh('original-refresh-token');

    expect(result.accessToken).toBe('access-token');
    expect(db.insert).toHaveBeenCalledWith(customerRefreshTokens);
    // No revoke-all: the second tab simply gets its own token.
    expect(db.update).not.toHaveBeenCalled();
  });

  it('a duplicate inside grace with no live session is still rejected', async () => {
    const { service, stored, db } = createService();
    stored.revokedAt = new Date();

    await expect(service.refresh('original-refresh-token')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(db.update).toHaveBeenCalledWith(customerRefreshTokens);
  });

  it('reuse after the grace window revokes every session', async () => {
    const { service, stored, db } = createService({ liveRows: [{ id: 'live-child' }] });
    stored.revokedAt = new Date(Date.now() - 120_000);

    await expect(service.refresh('original-refresh-token')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(db.update).toHaveBeenCalledWith(customerRefreshTokens);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('rejects an expired token without minting anything', async () => {
    const { service, stored, db } = createService();
    stored.expiresAt = new Date(Date.now() - 1_000);

    await expect(service.refresh('original-refresh-token')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(db.insert).not.toHaveBeenCalled();
  });
});
