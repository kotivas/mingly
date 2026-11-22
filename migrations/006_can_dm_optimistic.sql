-- Telegram does not say beforehand whether the bot may write to a user, so everybody is assumed
-- reachable until a delivery fails (the bot then sets can_dm = false) or the user blocks the bot.
ALTER TABLE users ALTER COLUMN can_dm SET DEFAULT true;
-- Every false so far is the old default, not a real refusal.
UPDATE users SET can_dm = true WHERE NOT can_dm;
