import { computeRatings, type RatingChange } from '../rating/elo.js';
import type { Db } from './pool.js';

/** The part of a finished match that rating needs. */
export interface RatedMatch {
  matchId: number;
  groupId: number;
  ratingWeight: number;
  placements: Array<{ userId: number; place: number }>;
}

export interface LeaderboardEntry {
  userId: number;
  firstName: string;
  lastName: string | null;
  username: string | null;
  photoUrl: string | null;
  rating: number;
  gamesPlayed: number;
  wins: number;
  draws: number;
}

/**
 * Apply a finished match to the group's ratings and counters. Run inside the transaction that
 * finishes the match, so the result and the rating change are stored together.
 * A win is first place unless everybody tied; a tie of all players is a draw.
 */
export async function applyMatchRating(db: Db, match: RatedMatch): Promise<RatingChange[]> {
  const ids = match.placements.map((p) => p.userId);
  // Lock rows in a fixed order so concurrent matches in other rooms cannot deadlock.
  const { rows } = await db.query<{ user_id: number; rating: number }>(
    `SELECT user_id, rating FROM group_members
      WHERE group_id = $1 AND user_id = ANY($2::bigint[])
      ORDER BY user_id FOR UPDATE`,
    [match.groupId, ids],
  );
  const current = new Map(rows.map((r) => [r.user_id, r.rating]));

  const rated = match.placements.filter((p) => current.has(p.userId));
  if (rated.length < 2) return [];

  const changes = computeRatings(
    rated.map((p) => ({ userId: p.userId, rating: current.get(p.userId)!, place: p.place })),
    match.ratingWeight,
  );
  const allTied = rated.every((p) => p.place === rated[0]!.place);
  const placeOf = new Map(rated.map((p) => [p.userId, p.place]));
  const flags = changes.map((c) => {
    const win = !allTied && placeOf.get(c.userId) === 1;
    return { win: win ? 1 : 0, draw: allTied ? 1 : 0 };
  });

  const userIds = changes.map((c) => c.userId);
  await db.query(
    `UPDATE group_members gm
        SET rating = t.after, games_played = gm.games_played + 1,
            wins = gm.wins + t.win, draws = gm.draws + t.draw
       FROM unnest($2::bigint[], $3::int[], $4::int[], $5::int[]) AS t(user_id, after, win, draw)
      WHERE gm.group_id = $1 AND gm.user_id = t.user_id`,
    [match.groupId, userIds, changes.map((c) => c.after), flags.map((f) => f.win), flags.map((f) => f.draw)],
  );
  await db.query(
    `UPDATE match_players mp
        SET rating_before = t.before, rating_after = t.after
       FROM unnest($2::bigint[], $3::int[], $4::int[]) AS t(user_id, before, after)
      WHERE mp.match_id = $1 AND mp.user_id = t.user_id`,
    [match.matchId, userIds, changes.map((c) => c.before), changes.map((c) => c.after)],
  );
  return changes;
}

/** How many players the group leaderboard shows. */
export const LEADERBOARD_SIZE = 10;

/** Top players of a group by rating; ties are broken by more wins, then by earlier join. */
export async function getLeaderboard(db: Db, groupId: number, limit = LEADERBOARD_SIZE): Promise<LeaderboardEntry[]> {
  const { rows } = await db.query(
    `SELECT u.id, u.first_name, u.last_name, u.username, u.photo_url,
            m.rating, m.games_played, m.wins, m.draws
       FROM group_members m
       JOIN users u ON u.id = m.user_id
      WHERE m.group_id = $1 AND m.is_active
      ORDER BY m.rating DESC, m.wins DESC, m.joined_at, u.id
      LIMIT $2`,
    [groupId, limit],
  );
  return rows.map((r) => ({
    userId: r.id,
    firstName: r.first_name,
    lastName: r.last_name,
    username: r.username,
    photoUrl: r.photo_url,
    rating: r.rating,
    gamesPlayed: r.games_played,
    wins: r.wins,
    draws: r.draws,
  }));
}
