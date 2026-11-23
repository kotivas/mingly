-- Product events: the few things that cannot be derived from the other tables (who opened the app
-- and when). Matches, groups and invites are reported straight from their own tables.
CREATE TABLE events (
  id        bigserial PRIMARY KEY,
  at        timestamptz NOT NULL DEFAULT now(),
  kind      text NOT NULL,
  -- Plain ids, no foreign keys: history must outlive a deleted group or user.
  group_id  bigint,
  user_id   bigint,
  props     jsonb NOT NULL DEFAULT '{}'
);

CREATE INDEX events_kind_at ON events (kind, at);
CREATE INDEX events_user_at ON events (user_id, at) WHERE user_id IS NOT NULL;
CREATE INDEX events_group_at ON events (group_id, at) WHERE group_id IS NOT NULL;
