/**
 * Gateway seam.
 *
 * Every collection rail (N-Genius/Stanbic today, telco request-to-pay or an
 * aggregator later) implements this interface. `PaymentIntentsService` only
 * ever talks to a gateway through these three methods, so swapping sandbox
 * → production, or N-Genius → another rail, is an adapter change — never a
 * change to the POS or storefront flows.
 */

export type PaymentChannel = 'card' | 'momo';

/** How the payer is asked to authorise the collection. */
export type IntentDelivery =
  // Hosted payment page — customer opens a link/QR and approves there
  | 'redirect'
  // Direct request-to-pay: the gateway pushes a prompt to the payer's handset
  | 'push';

export interface CreateGatewayOrderInput {
  /** Our idempotency reference (payment_intent.reference) */
  reference: string;
  amountPesewas: number;
  currency?: string;
  channel: PaymentChannel;
  /** Where to send the payer after the hosted page finishes */
  redirectUrl?: string;
  cancelUrl?: string;
  email?: string;
  /** Required for push rails; ignored by hosted-page gateways */
  payerPhone?: string;
  payerNetwork?: 'MTN' | 'Telecel' | 'AT';
  description?: string;
  metadata?: Record<string, unknown>;
  /**
   * Payer identity/address. Hosted gateways use it to pre-fill the page and as
   * the billing/shipping block that wallets and some acquirers require before
   * they will offer an alternative payment method.
   */
  customer?: {
    name?: string;
    email?: string;
    phone?: string;
    address?: {
      line1?: string;
      city?: string;
      region?: string;
      countryCode?: string;
    };
  };
  /** Human-readable reference the merchant portal can be searched by */
  merchantOrderReference?: string;
}

export interface GatewayOrderResult {
  /** Gateway-side identifier used for every later verify (N-Genius order UUID) */
  gatewayOrderRef: string;
  /** Hosted payment page URL, when the gateway returns one */
  paymentUrl?: string;
  delivery: IntentDelivery;
  /** Raw gateway state right after creation, e.g. OPEN / PENDING */
  state: string;
  /**
   * Payment methods the gateway says this outlet can actually take, keyed by
   * family — e.g. `{ card: ['VISA'], wallet: ['MTN_MOMO'] }`. This is the only
   * trustworthy source for "can we take MoMo yet?"; an empty/absent wallet
   * list means the page will only offer cards.
   */
  availableMethods?: Record<string, string[]>;
}

export interface GatewayPaymentStatus {
  /** Normalised lifecycle: captured | authorized | pending | failed */
  status: 'captured' | 'authorized' | 'pending' | 'failed';
  /** Raw state string exactly as the gateway reported it (kept for support) */
  rawState: string;
  amountMinor?: number;
  currency?: string;
  paymentMethod?: string;
  cardScheme?: string;
  maskedPan?: string;
  failureReason?: string;
}

export interface GatewayCapabilities {
  methods: Record<string, string[]>;
  observedAt: string;
}

export interface PaymentGateway {
  readonly name: string;
  /** True only when the rail can originate a prompt without the payer tapping a link. */
  supportsPush(channel: PaymentChannel): boolean;
  createOrder(input: CreateGatewayOrderInput): Promise<GatewayOrderResult>;
  getStatus(gatewayOrderRef: string): Promise<GatewayPaymentStatus>;
  /** Close an unpaid order so an abandoned link can never be paid later. */
  cancelOrder?(gatewayOrderRef: string): Promise<boolean>;
  /** Last method list the gateway advertised, if any order has been created. */
  capabilities?(): GatewayCapabilities | null;
}
