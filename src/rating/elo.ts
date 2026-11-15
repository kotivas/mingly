/**
 * Elo-style rating. Every pair of players is scored as a separate duel and the results are
 * averaged, so the same code covers 2-player and free-for-all games. Pure functions only.
 */

export const START_RATING = 1000;
export const K_FACTOR = 32;

export interface RatingInput {
  userId: number;
  rating: number;
  /** 1 = first place; equal places are a tie. */
  place: number;
}

export interface RatingChange {
  userId: number;
  before: number;
  after: number;
}

/** Probability that a player rated `a` beats one rated `b`. */
export function expectedScore(a: number, b: number): number {
  return 1 / (1 + 10 ** ((b - a) / 400));
}

/**
 * Rating changes for one match. `weight` scales the stakes (the game's `ratingWeight`).
 * Ratings never drop below zero.
 */
export function computeRatings(players: RatingInput[], weight: number, k = K_FACTOR): RatingChange[] {
  const n = players.length;
  return players.map((p) => {
    if (n < 2) return { userId: p.userId, before: p.rating, after: p.rating };
    let surplus = 0;
    for (const q of players) {
      if (q === p) continue;
      const actual = p.place < q.place ? 1 : p.place === q.place ? 0.5 : 0;
      surplus += actual - expectedScore(p.rating, q.rating);
    }
    const delta = Math.round((k * weight * surplus) / (n - 1));
    return { userId: p.userId, before: p.rating, after: Math.max(0, p.rating + delta) };
  });
}
