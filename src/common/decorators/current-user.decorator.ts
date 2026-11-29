import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { FastifyRequest } from 'fastify';

export interface JwtPayload {
  sub: string;       // staffProfile.id or customer.id
  role: string;
  storeId: string;   // empty string '' for customer tokens (no home store)
  type?: 'staff' | 'customer';
  /** Session family this access token belongs to (see refresh_token.family_id). */
  sid?: string;
  iat?: number;
  exp?: number;
}

export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): JwtPayload => {
    const request = ctx.switchToHttp().getRequest<FastifyRequest & { user: JwtPayload; effectiveStoreId?: string }>();
    return request.effectiveStoreId
      ? { ...request.user, storeId: request.effectiveStoreId }
      : request.user;
  },
);
