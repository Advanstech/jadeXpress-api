export default () => ({
  app: {
    nodeEnv: process.env.NODE_ENV ?? 'development',
    port: parseInt(process.env.PORT ?? '3001', 10),
    apiPrefix: process.env.API_PREFIX ?? 'api/v1',
    corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000,http://localhost:3002')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  },
  database: {
    url: process.env.DATABASE_URL!,
  },
  jwt: {
    secret: process.env.JWT_SECRET!,
    expiresIn: process.env.JWT_EXPIRES_IN ?? '15m',
    refreshSecret: process.env.JWT_REFRESH_SECRET!,
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN ?? '7d',
  },
  tax: {
    vatRateBps: parseInt(process.env.VAT_RATE_BPS ?? process.env.VAT_RATE ?? '1500', 10),
    nhilRateBps: parseInt(process.env.NHIL_RATE_BPS ?? process.env.NHIL_RATE ?? '250', 10),
    getfundRateBps: parseInt(process.env.GETFUND_RATE_BPS ?? process.env.GETFUND_RATE ?? '250', 10),
  },
  ai: {
    openaiApiKey: process.env.OPENAI_API_KEY,
    geminiApiKey: process.env.GEMINI_API_KEY,
    model: process.env.AI_MODEL ?? 'gpt-4o-mini',
  },
  upload: {
    maxFileSizeMb: parseInt(process.env.MAX_FILE_SIZE_MB ?? '10', 10),
  },
  cloudinary: {
    cloudName: process.env.CLOUDINARY_CLOUD_NAME,
    apiKey: process.env.CLOUDINARY_API_KEY,
    apiSecret: process.env.CLOUDINARY_API_SECRET,
  },
  storefront: {
    // Physical store that fulfils online orders — its stockItems pool is what
    // the storefront sells from. Unset = first active store.
    storeId: process.env.STOREFRONT_STORE_ID,
    // Public base URL of the ecommerce frontend — used for payment redirect/cancel URLs.
    appUrl: process.env.STOREFRONT_APP_URL ?? 'http://localhost:3000',
  },
  pos: {
    // Public base URL of the staff POS web app — where a till collection sends
    // the payer's phone when the hosted pay page hands back (/pay/complete).
    appUrl: process.env.POS_APP_URL ?? 'https://pos.jadexpressgh.com',
  },
  payments: {
    paystackSecretKey: process.env.PAYSTACK_SECRET_KEY,
    paystackPublicKey: process.env.PAYSTACK_PUBLIC_KEY,
    paystackCallbackUrl: process.env.PAYSTACK_CALLBACK_URL,
    momoApiUser: process.env.MOMO_API_USER,
    momoApiKey: process.env.MOMO_API_KEY,
    momoSubscriptionKey: process.env.MOMO_SUBSCRIPTION_KEY,
    momoBaseUrl:
      process.env.MOMO_BASE_URL ?? 'https://sandbox.momodeveloper.mtn.com',
    momoEnvironment: process.env.MOMO_ENVIRONMENT ?? 'sandbox',
    stanbic: {
      merchantId: process.env.STANBIC_MERCHANT_ID,
      apiKey: process.env.STANBIC_API_KEY,
      secretKey: process.env.STANBIC_SECRET_KEY,
      baseUrl:
        process.env.STANBIC_BASE_URL ??
        process.env.ADVANSIS_BASE_URL ??
        'https://api.advansistechnologies.com/v1',
      callbackUrl: process.env.STANBIC_CALLBACK_URL,
      webhookSecret: process.env.STANBIC_WEBHOOK_SECRET,
    },
    // Network International N-Genius Hosted Payment Page (Stanbic Bank Ghana)
    ngenius: {
      apiKey: process.env.NGENIUS_API_KEY,
      outletReference:
        process.env.NGENIUS_OUTLET_REFERENCE ?? 'e0ca9e39-8a45-4f6d-9bcb-7b86e599da5c',
      baseUrl:
        process.env.NGENIUS_BASE_URL ?? 'https://api-gateway.sandbox.stanbicbank.com.gh',
      realmName: process.env.NGENIUS_REALM ?? 'StanbicBankGhana',
      redirectUrl: process.env.NGENIUS_REDIRECT_URL,
      trackId: process.env.NGENIUS_TRACK_ID ?? 'jadexpress-pos',
      // Optional comma list (uppercase) restricting the paypage, e.g. "VISA,MASTERCARD".
      // Leave unset until the outlet actually advertises the methods (see
      // GET /payments/gateway/capabilities) — naming an unprovisioned method
      // makes order creation fail.
      offerOnly: process.env.NGENIUS_OFFER_ONLY,
      // Optional comma list of host suffixes the hosted paypage may live on,
      // e.g. "paypage.stanbicbank.com.gh,paypage.sandbox.stanbicbank.com.gh".
      // Derived from baseUrl when unset; the POS blocks any other host.
      payHosts: process.env.NGENIUS_PAY_HOSTS,
      // Optional: set once Stanbic issues a signing secret for the callback.
      webhookSecret: process.env.NGENIUS_WEBHOOK_SECRET,
    },
  },
});
