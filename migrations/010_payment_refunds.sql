-- A payment can be refunded (Telegram refundStarPayment); the time is kept so it is refunded only once.
ALTER TABLE cosmetic_payments ADD COLUMN refunded_at timestamptz;
