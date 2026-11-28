-- Payments for cosmetics in Telegram Stars. One row per successful payment, keyed by Telegram's charge
-- id, so a payment that Telegram reports twice is recorded once and can be refunded later by its id.
CREATE TABLE cosmetic_payments (
  charge_id    text PRIMARY KEY,
  telegram_id  bigint NOT NULL,
  item_id      text NOT NULL,
  -- Stars paid.
  stars        integer NOT NULL,
  paid_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX cosmetic_payments_user ON cosmetic_payments (telegram_id);
