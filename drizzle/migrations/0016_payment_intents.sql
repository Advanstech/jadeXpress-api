-- Payment intents: one row per gateway collection attempt (POS + storefront).
-- `captured` is the only status that may accompany a completed sale.
CREATE TABLE IF NOT EXISTS payment_intent (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference varchar(64) NOT NULL UNIQUE,
  gateway varchar(30) NOT NULL DEFAULT 'ngenius',
  channel varchar(20) NOT NULL,
  status varchar(30) NOT NULL DEFAULT 'created',
  delivery varchar(20) NOT NULL DEFAULT 'redirect',
  amount_pesewas integer NOT NULL,
  currency_code varchar(10) NOT NULL DEFAULT 'GHS',
  store_id uuid REFERENCES store(id),
  sale_id uuid,
  storefront_order_id uuid,
  customer_id uuid REFERENCES customer(id),
  cashier_id uuid REFERENCES staff_profile(id),
  payer_phone varchar(30),
  payer_network varchar(30),
  gateway_order_ref varchar(100),
  payment_url text,
  gateway_state varchar(40),
  failure_reason text,
  expires_at timestamptz,
  captured_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS payment_intent_store_created_idx
  ON payment_intent (store_id, created_at);
CREATE INDEX IF NOT EXISTS payment_intent_status_idx
  ON payment_intent (status);
CREATE INDEX IF NOT EXISTS payment_intent_gateway_ref_idx
  ON payment_intent (gateway_order_ref);
CREATE INDEX IF NOT EXISTS payment_intent_sale_idx
  ON payment_intent (sale_id);
CREATE INDEX IF NOT EXISTS payment_intent_order_idx
  ON payment_intent (storefront_order_id);

-- How a payment row was verified: gateway (API-confirmed), terminal (physical
-- device slip), manual (cashier-typed reference). Keeps attested money
-- distinguishable from verified money in reports.
ALTER TABLE payment ADD COLUMN IF NOT EXISTS source varchar(20) NOT NULL DEFAULT 'manual';
ALTER TABLE payment ADD COLUMN IF NOT EXISTS terminal_id varchar(50);
ALTER TABLE payment ADD COLUMN IF NOT EXISTS card_last4 varchar(4);
ALTER TABLE payment ADD COLUMN IF NOT EXISTS approval_code varchar(30);
ALTER TABLE payment ADD COLUMN IF NOT EXISTS slip_url text;
