-- Core identity tables: users, groups (rooms), per-group player profiles.

CREATE TABLE users (
  id             bigserial PRIMARY KEY,
  telegram_id    bigint NOT NULL UNIQUE,
  first_name     text NOT NULL,
  last_name      text,
  username       text,
  photo_url      text,
  language_code  text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- One room per Telegram group.
CREATE TABLE groups (
  id                      bigserial PRIMARY KEY,
  -- Short opaque id used in the Mini App start_param.
  public_id               text NOT NULL UNIQUE,
  telegram_chat_id        bigint NOT NULL UNIQUE,
  title                   text NOT NULL,
  created_by_telegram_id  bigint,
  -- Reserved for seasonal ratings; unused for now.
  season_id               integer NOT NULL DEFAULT 0,
  settings                jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

-- A player's profile inside one group: rating, xp and currency are per group.
CREATE TABLE group_members (
  group_id      bigint NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id       bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rating        integer NOT NULL DEFAULT 1000,
  xp            integer NOT NULL DEFAULT 0,
  balance       bigint NOT NULL DEFAULT 0,
  stats         jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_active     boolean NOT NULL DEFAULT true,
  joined_at     timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id)
);

CREATE INDEX group_members_leaderboard
  ON group_members (group_id, rating DESC)
  WHERE is_active;
