-- Invitations to a group's room, sent by the bot as private messages.

-- Whether the bot may write to the user in private: the user pressed Start, allowed messages in the
-- Mini App, or has not blocked the bot since. Only such users can be invited.
ALTER TABLE users ADD COLUMN can_dm boolean NOT NULL DEFAULT false;

-- One row per invitation sent; the newest row of a (group, invitee) pair drives the cooldown.
CREATE TABLE invites (
  id            bigserial PRIMARY KEY,
  group_id      bigint NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  from_user_id  bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_user_id    bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX invites_invitee ON invites (group_id, to_user_id, created_at DESC);
CREATE INDEX invites_sender ON invites (from_user_id, created_at DESC);
