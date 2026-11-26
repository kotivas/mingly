-- Cosmetics: what a player owns and what they wear. Plain Telegram ids, no foreign keys: a player can
-- buy something before they have opened any group, and the history must outlive a deleted user.
CREATE TABLE user_cosmetics (
  telegram_id  bigint NOT NULL,
  item_id      text NOT NULL,
  acquired_at  timestamptz NOT NULL DEFAULT now(),
  -- Price in Telegram Stars at the time of purchase (0 for a free item).
  price        integer NOT NULL,
  PRIMARY KEY (telegram_id, item_id)
);

-- One worn item per slot (for now only the nameplate).
CREATE TABLE user_equipment (
  telegram_id  bigint NOT NULL,
  slot         text NOT NULL,
  item_id      text NOT NULL,
  PRIMARY KEY (telegram_id, slot)
);
