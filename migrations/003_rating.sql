-- Rating history per match and simple per-group counters.
ALTER TABLE match_players
  ADD COLUMN rating_before integer,
  ADD COLUMN rating_after  integer;

ALTER TABLE group_members
  ADD COLUMN games_played integer NOT NULL DEFAULT 0,
  ADD COLUMN wins         integer NOT NULL DEFAULT 0,
  ADD COLUMN draws        integer NOT NULL DEFAULT 0;
