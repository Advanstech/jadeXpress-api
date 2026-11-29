import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, HttpException } from '@nestjs/common';
import { GlobalExceptionFilter } from './http-exception.filter';

/**
 * Fastify plugins throw plain `Error`s that only carry a `statusCode`. Before
 * this filter learned about them, an exhausted login bucket answered 500
 * ("Internal server error") instead of 429, so the cashier saw a phantom
 * outage and kept retrying — the 500s in the mobile login console.
 */
function hostWith(request: Record<string, unknown> = {}) {
  const reply = {
    status: vi.fn().mockReturnThis(),
    header: vi.fn().mockReturnThis(),
    send: vi.fn().mockReturnThis(),
  };
  const host = {
    switchToHttp: () => ({
      getResponse: () => reply,
      getRequest: () => ({ method: 'POST', url: '/api/v1/auth/login', id: 'req-1', ...request }),
    }),
  };
  return { reply, host };
}

function frameworkError(message: string, statusCode: number, headers?: Record<string, string>) {
  return Object.assign(new Error(message), { statusCode, headers });
}

describe('GlobalExceptionFilter', () => {
  const filter = new GlobalExceptionFilter();

  it('passes a Nest HttpException through untouched', () => {
    const { reply, host } = hostWith();
    filter.catch(new BadRequestException({ message: 'Validation failed' }), host as never);

    expect(reply.status).toHaveBeenCalledWith(400);
    expect(reply.send.mock.calls[0][0]).toMatchObject({
      statusCode: 400,
      message: { message: 'Validation failed' },
      requestId: 'req-1',
    });
  });

  it('keeps a plugin-raised 429 a 429 and forwards the message', () => {
    const { reply, host } = hostWith();
    filter.catch(
      frameworkError('Rate limit exceeded, retry in 55 seconds', 429, { 'retry-after': '55' }),
      host as never,
    );

    expect(reply.status).toHaveBeenCalledWith(429);
    expect(reply.header).toHaveBeenCalledWith('retry-after', '55');
    expect(reply.send.mock.calls[0][0]).toMatchObject({
      statusCode: 429,
      message: 'Rate limit exceeded, retry in 55 seconds',
    });
  });

  it('accepts a numeric-string status and other framework 4xx codes', () => {
    const { reply, host } = hostWith();
    filter.catch(frameworkError('Request body is too large', 413), host as never);

    expect(reply.status).toHaveBeenCalledWith(413);
    const numeric = hostWith();
    filter.catch(frameworkError('Unsupported Media Type', '415' as never), numeric.host as never);
    expect(numeric.reply.status).toHaveBeenCalledWith(415);
  });

  it('never leaks the internals of a genuine fault', () => {
    const { reply, host } = hostWith();
    filter.catch(new TypeError('Cannot read properties of undefined'), host as never);

    expect(reply.status).toHaveBeenCalledWith(500);
    expect(reply.send.mock.calls[0][0]).toMatchObject({ message: 'Internal server error' });
  });

  it('treats an out-of-range status code as a server fault', () => {
    const { reply, host } = hostWith();
    filter.catch(frameworkError('weird', 42), host as never);

    expect(reply.status).toHaveBeenCalledWith(500);
  });

  it('still honours an HttpException carrying its own headers', () => {
    const { reply, host } = hostWith();
    const tooMany = new HttpException(
      { statusCode: 429, message: 'Slow down' },
      429,
    );
    filter.catch(tooMany, host as never);

    expect(reply.status).toHaveBeenCalledWith(429);
    expect(reply.send.mock.calls[0][0]).toMatchObject({
      message: { statusCode: 429, message: 'Slow down' },
    });
  });
});