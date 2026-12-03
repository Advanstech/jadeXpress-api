import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InitializeNgeniusDto } from './dto/initialize-ngenius.dto';
import {
  CreateGatewayOrderInput,
  GatewayCapabilities,
  GatewayOrderResult,
  GatewayPaymentStatus,
  PaymentChannel,
  PaymentGateway,
} from './gateway.interface';

/**
 * Network International N-Genius — Stanbic Bank Ghana collection rail.
 *
 * Flow (all three calls verified against the Stanbic sandbox):
 *   POST /identity/auth/access-token            → bearer token (5 min)
 *   POST /transactions/outlets/{ref}/orders     → order + hosted payment page
 *   GET  /reporting/outlets/{ref}/orders/{uuid} → lifecycle state for verify
 *
 * Implementation of the `PaymentGateway` seam — `PaymentIntentsService` is the
 * only caller, so the POS and storefront never speak N-Genius directly.
 */
@Injectable()
export class NgeniusService implements PaymentGateway, OnModuleInit {
  readonly name = 'ngenius';
  private readonly logger = new Logger(NgeniusService.name);
  /** Last method list the outlet advertised on an order-create response. */
  private lastMethods: GatewayCapabilities | null = null;

  constructor(private readonly config: ConfigService) {}

  /**
   * Learn the outlet's method list once per process so the storefront never
   * advertises a tender the bank has not provisioned. Costs one GHS 1.00 order
   * that is cancelled immediately. Set NGENIUS_PROBE_ON_BOOT=false to skip.
   */
  async onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    if (process.env.NGENIUS_PROBE_ON_BOOT === 'false') return;
    if (!this.cfg.apiKey) return;
    try {
      await this.probeCapabilities();
    } catch (err: any) {
      this.logger.warn(`Capability warm-up skipped: ${err?.message ?? err}`);
    }
  }

  private get cfg() {
    return {
      apiKey: this.config.get<string>('payments.ngenius.apiKey'),
      outletRef: this.config.get<string>('payments.ngenius.outletReference'),
      baseUrl:
        this.config.get<string>('payments.ngenius.baseUrl') ??
        'https://api-gateway.ngenius-payments.com',
      realmName: this.config.get<string>('payments.ngenius.realmName') ?? 'ni',
      redirectUrl: this.config.get<string>('payments.ngenius.redirectUrl'),
      trackId: this.config.get<string>('payments.ngenius.trackId') ?? 'jadexpress-pos',
      // Optional comma list (uppercase) that restricts the paypage, e.g.
      // "VISA,MASTERCARD". Leave unset to show everything the outlet offers.
      // NOTE: naming a method the outlet/currency is not provisioned for makes
      // order creation fail outright — only set this from a real capability probe.
      offerOnly: this.config.get<string>('payments.ngenius.offerOnly'),
    };
  }

  /**
   * What the outlet can actually take, as last advertised by the gateway.
   * The hosted page can only display methods configured for the outlet by the
   * bank — this never adds anything, it just reports the truth.
   */
  capabilities(): GatewayCapabilities | null {
    return this.lastMethods;
  }

  /**
   * Host suffixes a hosted-page link may live on. The POS refuses to open a
   * pay link from anywhere else, so a misconfigured intent can never send a
   * customer to a site that is not the bank's.
   *
   * Derived from NGENIUS_BASE_URL, whose paypage is a sibling host
   * (api-gateway.sandbox.stanbicbank.com.gh → sandbox.stanbicbank.com.gh), and
   * widened by NGENIUS_PAY_HOSTS for pairs the derivation cannot see.
   */
  allowedPayHosts(): string[] {
    const hosts = new Set<string>();
    const override = this.config.get<string>('payments.ngenius.payHosts');
    for (const entry of (override ?? '').split(',')) {
      const host = entry.trim().toLowerCase().replace(/^\./, '');
      if (host) hosts.add(host);
    }
    try {
      const host = new URL(this.cfg.baseUrl).hostname.toLowerCase();
      hosts.add(host);
      const cut = host.indexOf('.');
      if (cut > 0) hosts.add(host.slice(cut + 1));
    } catch {
      // Malformed base URL — the explicit override list is all we can trust.
    }
    return [...hosts];
  }

  /**
   * The Stanbic outlet we are contracted for exposes the hosted payment page
   * only. Wallet selection (MTN / Telecel / AT) happens ON that page and the
   * network issues the PIN prompt there — we cannot originate a prompt from
   * the API. Flip this only when Stanbic confirms a collect/request-to-pay
   * endpoint for the outlet; the POS picks its delivery mode from this flag.
   */
  supportsPush(_channel: PaymentChannel): boolean {
    return false;
  }

  private async getAccessToken(): Promise<string> {
    const { apiKey, baseUrl, realmName } = this.cfg;
    if (!apiKey) {
      throw new InternalServerErrorException(
        'N-Genius API key is not configured — set NGENIUS_API_KEY',
      );
    }
    // N-Genius identity v1: the API key itself goes in the Basic header —
    // it is NOT double-base64-encoded.
    const res = await fetch(`${baseUrl}/identity/auth/access-token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${apiKey}`,
        'Content-Type': 'application/vnd.ni-identity.v1+json',
        Accept: 'application/vnd.ni-identity.v1+json',
      },
      body: JSON.stringify({ realmName }),
    });
    if (!res.ok) {
      const body = await res.text();
      this.logger.error(`N-Genius token request failed: ${res.status} ${body}`);
      throw new BadRequestException('Could not authenticate with N-Genius');
    }
    const json = await res.json();
    if (!json.access_token) throw new BadRequestException('N-Genius returned no access token');
    return json.access_token;
  }

  /** Create a hosted-payment order and return the paypage link. */
  async createOrder(input: CreateGatewayOrderInput): Promise<GatewayOrderResult> {
    const { outletRef, baseUrl, redirectUrl, trackId } = this.cfg;
    if (!outletRef) {
      throw new InternalServerErrorException(
        'N-Genius outlet reference is not configured — set NGENIUS_OUTLET_REFERENCE',
      );
    }
    const token = await this.getAccessToken();
    const backUrl = input.redirectUrl ?? redirectUrl;
    const { offerOnly } = this.cfg;

    // Billing/shipping block. Every field in it is mandatory once the block is
    // present, so it is only sent when we actually have a name + address — an
    // incomplete block is rejected by the gateway.
    const [firstName, ...restName] = (input.customer?.name ?? '').trim().split(/\s+/);
    const lastName = restName.join(' ');
    const addr = input.customer?.address;
    const hasAddress = Boolean(firstName && lastName && addr?.city);
    const addressBlock = hasAddress
      ? {
          firstName,
          lastName,
          address1: addr?.line1 || `${addr?.city}${addr?.region ? `, ${addr.region}` : ''}`,
          city: addr?.city!,
          countryCode: (addr?.countryCode || 'GH').toUpperCase().slice(0, 2),
        }
      : undefined;
    const merchantOrderReference = input.merchantOrderReference;

    const res = await fetch(`${baseUrl}/transactions/outlets/${outletRef}/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/vnd.ni-payment.v2+json',
        Accept: 'application/vnd.ni-payment.v2+json',
        'X-NI-Track-Id': trackId,
      },
      body: JSON.stringify({
        // Stanbic collection uses SALE = authorize + capture in one step —
        // appropriate for invoices paid in full at time of payment.
        action: 'SALE',
        amount: {
          currencyCode: input.currency ?? 'GHS',
          value: input.amountPesewas, // minor units (pesewas)
        },
        language: 'en',
        merchantAttributes: {
          redirectUrl: backUrl,
          cancelUrl: input.cancelUrl ?? backUrl,
          ...(input.description ? { displayName: input.description } : {}),
          // Restrict the paypage to a known-good subset. Unset by default: the
          // outlet decides what it can take, and naming a method it does not
          // have makes this call fail.
          ...(offerOnly ? { offerOnly } : {}),
        },
        ...(input.email ? { emailAddress: input.email } : {}),
        // Alphanumeric + hyphens only, per the API contract — so the merchant
        // portal can be searched by our order number.
        ...(merchantOrderReference
          ? { merchantOrderReference: merchantOrderReference.replace(/[^A-Za-z0-9-]/g, '-').slice(0, 40) }
          : {}),
        ...(addressBlock ? { billingAddress: addressBlock, shippingAddress: addressBlock } : {}),
      }),
    });

    const json = await res.json().catch(() => null);
    if (!res.ok) {
      this.logger.error(`N-Genius order create failed: ${res.status} ${JSON.stringify(json)}`);
      throw new BadRequestException('N-Genius could not create the payment order');
    }

    const paymentLink: string | undefined =
      json?._links?.payment?.href ?? json?._links?.['cnp:payment-link']?.href;
    const selfLink: string | undefined = json?._links?.self?.href;
    if (!paymentLink) {
      this.logger.error(`N-Genius response missing payment link: ${JSON.stringify(json)}`);
      throw new BadRequestException('N-Genius did not return a payment page link');
    }

    // The UUID inside the self-link is what the reporting endpoint needs:
    // .../orders/{orderRef} — json.reference carries the same UUID.
    const gatewayOrderRef =
      json?.reference ?? selfLink?.split('/').pop() ?? input.reference;

    // "Can this outlet take MoMo?" is answered here, not by the portal UI:
    // the create response lists every method family configured for the outlet.
    const methods = this.readAdvertisedMethods(json);
    if (methods) {
      this.lastMethods = { methods, observedAt: new Date().toISOString() };
      this.logger.log(
        `N-Genius outlet ${outletRef} advertises ${Object.entries(methods)
          .map(([family, list]) => `${family}=[${list.join(',')}]`)
          .join(' ')}`,
      );
    } else {
      this.logger.warn(`N-Genius create response had no paymentMethods block (order ${gatewayOrderRef})`);
    }

    return {
      gatewayOrderRef,
      paymentUrl: paymentLink,
      // Hosted page: the wallet/card choice — and therefore the PIN prompt —
      // happens on the bank's page, not through an API push.
      delivery: 'redirect',
      state: json?.status ?? 'OPEN',
      availableMethods: methods,
    };
  }

  /** `paymentMethods` is `{ card: [...], wallet: [...] }`; ignore anything odd. */
  private readAdvertisedMethods(json: any): Record<string, string[]> | undefined {
    const raw = json?.paymentMethods;
    if (!raw || typeof raw !== 'object') return undefined;
    const out: Record<string, string[]> = {};
    for (const [family, list] of Object.entries(raw)) {
      if (Array.isArray(list) && list.length) {
        out[family] = list.map((m) => String(m).toUpperCase());
      }
    }
    return Object.keys(out).length ? out : undefined;
  }

  /**
   * Ask the outlet directly: create a GHS 1.00 order, read the `paymentMethods`
   * block, then cancel it. Creates nothing chargeable and leaves no payable
   * link behind — used by the staff capabilities endpoint when the in-memory
   * cache is empty (e.g. right after a deploy).
   */
  async probeCapabilities(): Promise<GatewayCapabilities | null> {
    const { outletRef, baseUrl, redirectUrl, trackId } = this.cfg;
    if (!outletRef) return null;
    const token = await this.getAccessToken();
    const res = await fetch(`${baseUrl}/transactions/outlets/${outletRef}/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/vnd.ni-payment.v2+json',
        Accept: 'application/vnd.ni-payment.v2+json',
        'X-NI-Track-Id': trackId,
      },
      body: JSON.stringify({
        action: 'SALE',
        amount: { currencyCode: 'GHS', value: 100 },
        emailAddress: 'capability-probe@jadexpressgh.com',
        merchantOrderReference: 'JX-CAP-PROBE',
        merchantAttributes: { redirectUrl: redirectUrl ?? 'https://pos.jadexpressgh.com' },
      }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      this.logger.warn(`Capability probe failed: ${res.status} ${JSON.stringify(json)?.slice(0, 200)}`);
      return null;
    }
    const methods = this.readAdvertisedMethods(json);
    if (json?.reference) await this.cancelOrder(json.reference);
    if (!methods) return null;
    this.lastMethods = { methods, observedAt: new Date().toISOString() };
    this.logger.log(`Capability probe: ${JSON.stringify(methods)}`);
    return this.lastMethods;
  }

  /**
   * Close an unpaid order (PUT .../orders/{ref}/cancel). Only valid before the
   * payer has entered payment details; a late call simply fails and is logged —
   * never let it block our own cancellation.
   */
  async cancelOrder(gatewayOrderRef: string): Promise<boolean> {
    const { outletRef, baseUrl } = this.cfg;
    if (!outletRef || !gatewayOrderRef) return false;
    try {
      const token = await this.getAccessToken();
      const res = await fetch(
        `${baseUrl}/transactions/outlets/${outletRef}/orders/${gatewayOrderRef}/cancel`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/vnd.ni-payment.v2+json',
            Accept: 'application/vnd.ni-payment.v2+json',
          },
        },
      );
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        this.logger.warn(
          `N-Genius cancel ${gatewayOrderRef} returned ${res.status} ${body.slice(0, 200)}`,
        );
        return false;
      }
      return true;
    } catch (err: any) {
      this.logger.warn(`N-Genius cancel ${gatewayOrderRef} failed: ${err?.message ?? err}`);
      return false;
    }
  }

  /** Fetch and normalise the latest state of an N-Genius order. */
  async getStatus(gatewayOrderRef: string): Promise<GatewayPaymentStatus> {
    const { outletRef, baseUrl } = this.cfg;
    if (!outletRef || !gatewayOrderRef) {
      throw new BadRequestException('Missing outlet or order reference');
    }
    const token = await this.getAccessToken();
    // NOTE: the reporting endpoint rejects the ni-payment Accept header (406)
    // and returns a different shape — top-level `status` + `paymentCards[]`.
    const res = await fetch(
      `${baseUrl}/reporting/outlets/${outletRef}/orders/${gatewayOrderRef}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      this.logger.error(`N-Genius order status failed: ${res.status} ${JSON.stringify(json)}`);
      throw new BadRequestException('Could not retrieve N-Genius order status');
    }

    const card = json?.paymentCards?.[0];
    // Order lifecycle: OPEN → COMPLETED (paid) | CANCELLED.
    // Each payment entry carries its own state (PURCHASED/AUTHORIZED/DECLINED).
    // Cards live in paymentCards; a wallet/mobile-money collection surfaces in
    // its own family array, so scan every one of them rather than assuming card.
    const entry =
      card ??
      ['walletPayments', 'mobileMoneyPayments', 'payments', 'splitPaymentCards']
        .map((key) => json?.[key]?.[0])
        .find((candidate) => candidate && typeof candidate === 'object');
    // A card entry on the reporting API carries no `state` at all — the only
    // proof of a collection is the order's event log, so read the verdict from
    // there instead of trusting the bare order status.
    const settled = this.settledState(json, Boolean(entry));
    const rawState: string = settled ?? entry?.state ?? json?.status ?? 'UNKNOWN';
    const normalised = this.normalise(rawState, json?.status);

    return {
      status: normalised,
      rawState,
      amountMinor: entry?.amount?.value ?? json?.amount?.value,
      currency: entry?.amount?.currencyCode ?? json?.amount?.currencyCode,
      paymentMethod: entry?.paymentMethod ?? entry?.paymentType ?? entry?.network,
      cardScheme: entry?.cardScheme,
      maskedPan: entry?.maskedPanNumber ?? entry?.maskedCardNumber ?? entry?.maskedAccount,
      failureReason: normalised === 'failed' ? rawState : undefined,
    } satisfies GatewayPaymentStatus;
  }

  /**
   * Reporting API verdict for a hosted-page order. A successful `CAPTURE`
   * event is a settlement even though the top-level `status` only ever says
   * OPEN/CLOSE, and a CLOSE we did not cancel ourselves (`cancelled: true`,
   * `paymentCards: []` — what the sweeper leaves behind when a pay link
   * expires) is also a settlement. Anything else stays undecided so the caller
   * keeps the plain state.
   */
  private settledState(order: any, hasPaymentEntry: boolean): string | null {
    const events: any[] = Array.isArray(order?._embedded?.events) ? order._embedded.events : [];
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      const group = String(event?.eventGroupType ?? '').toUpperCase();
      if (group !== 'CAPTURE' && String(event?.eventName ?? '').toUpperCase() !== 'CAPTURED') {
        continue;
      }
      const status = String(event?.status ?? '').toUpperCase();
      if (['SUCCESS', 'SUCCEEDED', 'COMPLETED'].includes(status)) return 'CAPTURED';
      if (['FAILED', 'FAILURE', 'DECLINED', 'REJECTED'].includes(status)) return 'DECLINED';
    }
    const closed = String(order?.status ?? '').toUpperCase() === 'CLOSE';
    if (closed && order?.cancelled !== true && hasPaymentEntry) return 'CAPTURED';
    return null;
  }

  private normalise(
    state: string,
    orderState?: string,
  ): GatewayPaymentStatus['status'] {
    const s = (state ?? '').toUpperCase();
    const order = (orderState ?? '').toUpperCase();
    if (['PURCHASED', 'CAPTURED', 'COMPLETED'].includes(s) || order === 'COMPLETED') {
      return 'captured';
    }
    if (s === 'AUTHORIZED' || s === 'AUTHORISED') return 'authorized';
    if (['DECLINED', 'FAILED', 'CANCELLED', 'REVERSED'].includes(s) || order === 'CANCELLED') {
      return 'failed';
    }
    return 'pending';
  }

  /**
   * Legacy helper — kept for the staff-only `/payments/ngenius/initialize`
   * endpoint. The caller's `redirectUrl` is deliberately ignored: a return URL
   * is configuration, never input, so a pay link can only ever send the payer
   * back to our own domains.
   */
  async initializePayment(dto: InitializeNgeniusDto) {
    const result = await this.createOrder({
      reference: dto.reference,
      amountPesewas: dto.amount,
      currency: dto.currency ?? 'GHS',
      channel: 'card',
      email: dto.email,
      description: dto.description,
      metadata: dto.metadata,
    });
    return {
      reference: result.gatewayOrderRef,
      orderReference: result.gatewayOrderRef,
      paymentUrl: result.paymentUrl,
      status: 'PENDING',
    };
  }

  /**
   * Legacy shape used by the storefront order confirmation path
   * (`orders.service.markPaid`) — normalised status lives in `status`.
   */
  async getOrderStatus(orderReference: string) {
    const s = await this.getStatus(orderReference);
    return {
      reference: orderReference,
      orderReference,
      state: s.rawState,
      orderState: s.status.toUpperCase(),
      amount: s.amountMinor,
      currency: s.currency,
      paymentMethod: s.paymentMethod,
      cardScheme: s.cardScheme,
      maskedPan: s.maskedPan,
    };
  }

  /**
   * Extract the order reference from a webhook payload. Callers must still
   * verify the order server-side via getStatus — never trust the body alone.
   *
   * N-Genius nests the order under `order` (`order.reference`); the envelope
   * itself only carries `eventId`, `eventName` and `outletId`. Reading the
   * top-level `reference` alone silently ignored every real delivery.
   */
  extractWebhookReference(payload: any): string | null {
    return (
      payload?.order?.reference ??
      payload?.orderReference ??
      payload?.reference ??
      payload?.order?._links?.self?.href?.split('/').pop() ??
      payload?._links?.self?.href?.split('/').pop() ??
      payload?.event?._links?.order?.href?.split('/').pop() ??
      null
    );
  }
}
