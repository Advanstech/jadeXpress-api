import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import fastifyHelmet from '@fastify/helmet';
import fastifyCompress from '@fastify/compress';
import fastifyRateLimit from '@fastify/rate-limit';
import { sql } from 'drizzle-orm';
import { AppModule } from './app.module';
import { DRIZZLE } from './database/database.module';

async function bootstrap() {
  try {
    const app = await NestFactory.create<NestFastifyApplication>(
      AppModule,
      new FastifyAdapter({
        logger: false,
        bodyLimit: 10 * 1024 * 1024,
        // Behind Render/nginx — trust X-Forwarded-* so rate limiting sees real client IPs
        trustProxy: true,
        // Hard request timeout — no request may hang forever
        requestTimeout: 30_000,
        // Stay just above typical LB idle timeout (60s) to avoid premature resets
        keepAliveTimeout: 61_000,
      }),
      // Gateway webhooks are HMAC-signed over the exact request bytes — keep
      // the raw body so signature verification is not defeated by re-encoding.
      { rawBody: true },
    );

    const config = app.get(ConfigService);
    const port = config.getOrThrow<number>('app.port');
    const apiPrefix = config.getOrThrow<string>('app.apiPrefix');
    const corsOrigins = config.getOrThrow<string[]>('app.corsOrigins');
    const nodeEnv = config.getOrThrow<string>('app.nodeEnv');

    // ── Security & Header Hardening (Veracode / Banking Compliance) ─────────
    await app.register(fastifyHelmet, {
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          baseUri: ["'self'"],
          fontSrc: ["'self'", 'https:', 'data:'],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
          imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
          objectSrc: ["'none'"],
          scriptSrc: ["'self'"],
          scriptSrcAttr: ["'none'"],
          styleSrc: ["'self'", 'https:', "'unsafe-inline'"],
          upgradeInsecureRequests: [], // RFC spec: no value allowed (prevents Veracode 6.5 Medium error)
        },
      },
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
      hidePoweredBy: true,
      hsts: {
        maxAge: 63072000,
        includeSubDomains: true,
        preload: true,
      },
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      xContentTypeOptions: true,
      xFrameOptions: { action: 'deny' },
    });

    // ── Compression ────────────────────────────────────────────────────────
    await app.register(fastifyCompress);

    // ── Rate limiting ──────────────────────────────────────────────────────
    await app.register(fastifyRateLimit, {
      max: (req) => {
        // Stricter buckets for auth (brute force), AI (paid upstream calls)
        // and the staff email lookup (enumeration surface).
        // Every till and phone in a branch shares one public IP, so the auth
        // bucket is charged by the whole shop. Only routes that verify a
        // secret are brute-force surfaces; a rotated refresh token is a
        // 122-bit opaque value, and a client that fires several 401s at once
        // must never spend the bucket the next sign-in needs.
        if (req.url?.startsWith(`/${apiPrefix}/auth/`)) {
          if (req.url.includes('/auth/refresh')) return 120;
          if (req.url.includes('/auth/logout')) return 60;
          return 20;
        }
        if (
          req.url?.startsWith(`/${apiPrefix}/ai/`) ||
          req.url?.startsWith(`/${apiPrefix}/staff/lookup`)
        ) {
          return 20;
        }
        // Payments are public (storefront checkout) but hitting upstream
        // providers costs money and spams customer phones — keep it tight.
        // Intent polling is the exception: several tills behind one NAT IP
        // poll every few seconds while a customer approves on their phone.
        if (req.url?.startsWith(`/${apiPrefix}/payments/`)) {
          if (req.method === 'GET' && req.url.includes('/intents')) return 600;
          if (req.url.includes('/webhook')) return 120;
          return 30;
        }
        return 300;
      },
      timeWindow: '1 minute',
      allowList: ['127.0.0.1'],
    });

    // NOTE: @fastify/multipart is intentionally NOT registered globally.
    // Registering it globally intercepts the request body before Fastify's
    // built-in JSON parser, breaking all JSON endpoints.
    // File upload routes register it locally via a scoped plugin instead.

    // ── CORS ───────────────────────────────────────────────────────────────
    // Localhost origins (any port) are always allowed: authentication is
    // Bearer-token based, never cookies, so a page on localhost carries no
    // ambient authority — it cannot read another origin's stored tokens and
    // gains nothing a direct curl could not do. This keeps the Flutter web
    // harness and local development friction-free without weakening the
    // production allowlist for real internet origins.
    const isLocalhostOrigin = (origin: string) =>
      /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);
    app.enableCors({
      origin: (origin, cb) => {
        if (!origin) return cb(null, true); // native apps, curl — no Origin header
        if (nodeEnv !== 'production') return cb(null, true);
        if (isLocalhostOrigin(origin)) return cb(null, true);
        return cb(null, corsOrigins.includes(origin));
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    });

    // ── Global prefix ──────────────────────────────────────────────────────
    app.setGlobalPrefix(apiPrefix, {
      exclude: ['/health', '/'],
    });

    // ── Graceful shutdown ─────────────────────────────────────────────────
    // SIGTERM/SIGINT now run lifecycle hooks (DatabaseModule closes its pool)
    app.enableShutdownHooks();

    // ── OpenAPI / Swagger ──────────────────────────────────────────────────
    const enableSwagger =
      nodeEnv !== 'production' || process.env.SWAGGER_ENABLED === 'true';
    if (enableSwagger) {
      const swaggerConfig = new DocumentBuilder()
        .setTitle('JadeXpress POS API')
        .setDescription(
          'NestJS + Fastify + Drizzle + Neon — JadeXpress POS for jadexpressgh.com',
        )
        .setVersion('1.2')
        .addBearerAuth()
        .addTag('auth', 'Staff authentication — password & PIN login, token refresh, session rotation')
        .addTag('staff', 'Staff management, roles, shifts, activity feeds & audit logs')
        .addTag('branches', 'Store branches — creation, status, network overview')
        .addTag('inventory', 'Products, stock levels, batches, movements, adjustments, transfers & alerts')
        .addTag('sales', 'POS sales with Ghana VAT/NHIL/GETFund tax & loyalty')
        .addTag('customers', 'Customer profiles, loyalty points & credit')
        .addTag('suppliers', 'Suppliers, purchase orders, invoices, payments & OCR import')
        .addTag('expenses', 'Expense tracking with approval workflow & ledger posting')
        .addTag('refunds', 'Refund requests, approvals & restock')
        .addTag('eod', 'End-of-day cash reconciliation & variance review')
        .addTag('accounting', 'P&L, cash-flow, ledger, tax reports — all branch-scoped')
        .addTag('payments', 'N-Genius/Stanbic payment intents, outlet capabilities, terminal slips & webhook')
        .addTag('payment-authorizations', 'High-value payment authorization workflow')
        .addTag('payroll', 'Payroll cycles & payslips (manager/owner)')
        .addTag('invoicing', 'Customer invoices & proformas')
        .addTag('stock-intelligence', 'AI-powered reorder suggestions & demand forecast')
        .addTag('reporting', 'Sales KPIs, trends & analytics (branch-scoped)')
        .addTag('dashboard', 'Live dashboard metrics & sparklines')
        .addTag('ai', 'AI endpoints — invoice OCR (Gemini) & product matching')
        .addTag('uploads', 'Image uploads (Cloudinary) — invoices, products, slips')
        .addTag('push', 'Web-push subscription management')
        .addTag('settings', 'Store settings & configuration')
        .addTag('storefront', 'Public storefront — browse, checkout, order tracking, customer auth')
        .addTag('storefront-auth', 'Storefront customer auth — register, login/PIN, refresh, profile & PIN')
        .addTag('storefront-orders', 'Storefront orders — checkout, pay link, payment status, tracking & fulfilment')
        .addTag('storefront-addresses', 'Saved customer delivery addresses')
        .addTag('storefront-branches', 'Pickup branches for storefront checkout')
        .addTag('storefront-payments', 'Public outlet capability — which tender types the bank can actually take')
        .build();

      const document = SwaggerModule.createDocument(app, swaggerConfig);
      SwaggerModule.setup('docs', app, document, {
        swaggerOptions: { persistAuthorization: true },
      });
    }

    // ── Health checks ──────────────────────────────────────────────────────
    // /health        → liveness (no dependencies — for LB uptime pings)
    const fastifyInstance = app.getHttpAdapter().getInstance();

    // ── Strip Fingerprinting Headers (OWASP A5 / Veracode 3.5 Low) ─────────
    fastifyInstance.addHook('onSend', async (_req: any, reply: any) => {
      reply.raw.removeHeader('x-powered-by');
      reply.raw.removeHeader('X-Powered-By');
      reply.raw.removeHeader('server');
      reply.raw.removeHeader('Server');
    });
    fastifyInstance.get('/health', async () => ({
      status: 'ok',
      timestamp: new Date().toISOString(),
      env: nodeEnv,
      version: '1.0.0',
    }));

    const db = app.get(DRIZZLE);
    fastifyInstance.get('/health/ready', async (_req: unknown, reply: unknown) => {
      try {
        await db.execute(sql`select 1`);
        return { status: 'ok', db: 'up', timestamp: new Date().toISOString() };
      } catch {
        (reply as { code: (n: number) => void }).code(503);
        return { status: 'error', db: 'down', timestamp: new Date().toISOString() };
      }
    });

    await app.listen(port, '0.0.0.0');
    console.log(`🌿 JadeXpress API running on port ${port} [${nodeEnv}]`);
    if (enableSwagger) {
      console.log(`📖 Swagger docs: http://localhost:${port}/docs`);
    }

    // ── Process-level resilience ───────────────────────────────────────────
    // Log stray promise rejections but keep serving (a single rejection
    // should never take the whole POS backend down).
    process.on('unhandledRejection', (reason) => {
      console.error('❌ Unhandled promise rejection:', reason);
    });
    // An uncaught exception leaves the process in an undefined state —
    // log and exit so the platform restarts a clean instance.
    process.on('uncaughtException', (err) => {
      console.error('❌ Uncaught exception — exiting for clean restart:', err);
      process.exit(1);
    });
    // Safety net: if graceful shutdown (via enableShutdownHooks) ever hangs,
    // force-exit after 10s so deploys don't wedge.
    const forceExitTimer = (signal: string) => {
      console.log(`👋 ${signal} received — shutting down gracefully`);
      setTimeout(() => {
        console.error('⚠️ Graceful shutdown exceeded 10s — forcing exit');
        process.exit(0);
      }, 10_000).unref();
    };
    process.on('SIGTERM', () => forceExitTimer('SIGTERM'));
    process.on('SIGINT', () => forceExitTimer('SIGINT'));
  } catch (err) {
    console.error('❌ Failed to bootstrap application:', err);
    process.exit(1);
  }
}

bootstrap();