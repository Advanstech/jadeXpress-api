import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { FastifyReply, FastifyRequest } from 'fastify';

/**
 * Fastify plugins (rate-limit, multipart, body parser) throw plain `Error`
 * objects that carry only a `statusCode` — they never become a Nest
 * `HttpException`. Treating those as 500 told a rate-limited cashier the
 * server was broken on `POST /auth/login` instead of answering 429, and hid
 * every other framework 4xx (413 payload-too-large, 415 unsupported media).
 */
function httpStatusOf(exception: unknown): number {
  if (exception instanceof HttpException) return exception.getStatus();

  const carrier = exception as { statusCode?: unknown; status?: unknown };
  const raw = carrier?.statusCode ?? carrier?.status;
  const code = typeof raw === 'string' ? Number(raw) : raw;

  return typeof code === 'number' && code >= 400 && code <= 599
    ? code
    : HttpStatus.INTERNAL_SERVER_ERROR;
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const reply = ctx.getResponse<FastifyReply>();
    const request = ctx.getRequest<FastifyRequest>();

    const status = httpStatusOf(exception);

    const message =
      exception instanceof HttpException
        ? exception.getResponse()
        : status < 500
          ? // A framework 4xx explains itself ("Rate limit exceeded, retry in
            // 54 seconds"); only genuine faults stay opaque.
            ((exception as Error)?.message ?? 'Request rejected')
          : 'Internal server error';

    if (status >= 500) {
      this.logger.error(
        `[${request.method}] ${request.url} — ${status}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    // Keep the retry hint the rate limiter computed — the phone uses it to
    // tell the cashier how long to wait instead of failing silently.
    const retryAfter = (exception as { headers?: Record<string, unknown> })
      ?.headers?.['retry-after'];
    if (retryAfter !== undefined) {
      reply.header('retry-after', String(retryAfter));
    }

    reply.status(status).send({
      statusCode: status,
      timestamp: new Date().toISOString(),
      path: request.url,
      requestId: request.id,
      message,
    });
  }
}