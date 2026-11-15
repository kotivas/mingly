-- Matches: one row per game played in a room, with the full authoritative state.

CREATE TABLE matches (
  id           bigserial PRIMARY KEY,
  group_id     bigint NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  game_id      text NOT NULL,
  status       text NOT NULL CHECK (status IN ('active', 'finished', 'aborted')),
  -- Seed for the deterministic RNG handed to the game.
  seed         integer NOT NULL,
  -- Number of committed state changes; also guards against concurrent writers.
  version      integer NOT NULL DEFAULT 0,
  state        jsonb NOT NULL,
  -- Final placements and stats for finished matches, or the reason for aborted ones.
  outcome      jsonb,
  -- Informational copy of the current turn deadline; the game state is the source of truth.
  deadline_at  timestamptz,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- A room can have only one running match.
CREATE UNIQUE INDEX matches_one_active_per_group ON matches (group_id) WHERE status = 'active';
CREATE INDEX matches_group_history ON matches (group_id, finished_at DESC) WHERE status = 'finished';

CREATE TABLE match_players (
  match_id  bigint NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id   bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seat      integer NOT NULL,
  -- Filled when the match finishes; 1 = first place, ties share a place.
  place     integer,
  PRIMARY KEY (match_id, user_id),
  UNIQUE (match_id, seat)
);

CREATE INDEX match_players_user ON match_players (user_id);
