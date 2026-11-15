import type { Db } from './pool.js';
import type { LobbyUser } from '../lobby/room.js';

export interface ActiveMatchRow {
  id: number;
  groupId: number;
  gameId: string;
  seed: number;
  version: number;
  state: unknown;
  /** In seat order. */
  players: LobbyUser[];
}

const toDate = (ms: number | null): Date | null => (ms === null ? null : new Date(ms));

/** Create an active match and seat its players (in the given order). */
export async function insertMatch(
  db: Db,
  input: {
    groupId: number;
    gameId: string;
    seed: number;
    state: unknown;
    deadlineMs: number | null;
    playerIds: number[];
  },
): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO matches (group_id, game_id, status, seed, state, deadline_at)
     VALUES ($1, $2, 'active', $3, $4::jsonb, $5)
     RETURNING id`,
    [input.groupId, input.gameId, input.seed, JSON.stringify(input.state), toDate(input.deadlineMs)],
  );
  const matchId = rows[0]!.id;

  await db.query(
    `INSERT INTO match_players (match_id, user_id, seat)
     SELECT $1, t.user_id, t.seat - 1
       FROM unnest($2::bigint[]) WITH ORDINALITY AS t(user_id, seat)`,
    [matchId, input.playerIds],
  );
  return matchId;
}

/** Persist a new state. Returns false if the stored version is not `expectedVersion`. */
export async function updateMatchState(
  db: Db,
  input: { matchId: number; expectedVersion: number; state: unknown; deadlineMs: number | null },
): Promise<boolean> {
  const res = await db.query(
    `UPDATE matches
        SET state = $3::jsonb, version = version + 1, deadline_at = $4, updated_at = now()
      WHERE id = $1 AND version = $2 AND status = 'active'`,
    [input.matchId, input.expectedVersion, JSON.stringify(input.state), toDate(input.deadlineMs)],
  );
  return res.rowCount === 1;
}

/** Close a match and record places. Run inside a transaction. */
export async function finishMatch(
  db: Db,
  input: {
    matchId: number;
    expectedVersion: number;
    state: unknown;
    outcome: unknown;
    placements: Array<{ userId: number; place: number }>;
  },
): Promise<boolean> {
  const res = await db.query(
    `UPDATE matches
        SET status = 'finished', state = $3::jsonb, outcome = $4::jsonb, version = version + 1,
            deadline_at = NULL, finished_at = now(), updated_at = now()
      WHERE id = $1 AND version = $2 AND status = 'active'`,
    [
      input.matchId,
      input.expectedVersion,
      JSON.stringify(input.state),
      JSON.stringify(input.outcome),
    ],
  );
  if (res.rowCount !== 1) return false;

  await db.query(
    `UPDATE match_players mp
        SET place = t.place
       FROM unnest($2::bigint[], $3::int[]) AS t(user_id, place)
      WHERE mp.match_id = $1 AND mp.user_id = t.user_id`,
    [input.matchId, input.placements.map((p) => p.userId), input.placements.map((p) => p.place)],
  );
  return true;
}

/** Mark a match as unplayable (game bug, unknown game...). Ratings are not touched. */
export async function abortMatch(db: Db, matchId: number, reason: string): Promise<void> {
  await db.query(
    `UPDATE matches
        SET status = 'aborted', outcome = $2::jsonb, deadline_at = NULL,
            finished_at = now(), updated_at = now()
      WHERE id = $1 AND status = 'active'`,
    [matchId, JSON.stringify({ reason })],
  );
}

/** All running matches with their players, for restoring state after a restart. */
export async function loadActiveMatches(db: Db): Promise<ActiveMatchRow[]> {
  const matches = await db.query(
    `SELECT id, group_id, game_id, seed, version, state FROM matches WHERE status = 'active' ORDER BY id`,
  );
  if (matches.rows.length === 0) return [];

  const players = await db.query(
    `SELECT mp.match_id, u.id AS user_id, u.first_name, u.last_name, u.username, u.photo_url
       FROM match_players mp
       JOIN users u ON u.id = mp.user_id
      WHERE mp.match_id = ANY($1::bigint[])
      ORDER BY mp.match_id, mp.seat`,
    [matches.rows.map((m) => m.id)],
  );

  return matches.rows.map((m) => ({
    id: m.id,
    groupId: m.group_id,
    gameId: m.game_id,
    seed: m.seed,
    version: m.version,
    state: m.state,
    players: players.rows
      .filter((p) => p.match_id === m.id)
      .map((p) => ({
        userId: p.user_id,
        firstName: p.first_name,
        lastName: p.last_name,
        username: p.username,
        photoUrl: p.photo_url,
        // Telegram data is refreshed when the player reconnects.
        tag: null,
        isAdmin: false,
      })),
  }));
}
